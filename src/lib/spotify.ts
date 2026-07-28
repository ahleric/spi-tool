import axios, { AxiosRequestConfig } from "axios";
import { randomUUID } from "crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";

const SPOTIFY_ACCOUNTS_URL = "https://accounts.spotify.com/api/token";
const SPOTIFY_API_BASE_URL = "https://api.spotify.com/v1";

type TokenCache = {
  accessToken: string;
  expiresAt: number;
};

let tokenCache: TokenCache | null = null;
let rateLimitResetAt = 0; // epoch ms until which we should back off

// Request deduplication: track in-flight requests to avoid duplicate API calls
const inFlightRequests = new Map<string, Promise<any>>();

type SpotifyArtist = {
  id: string;
  name: string;
  popularity: number;
  followers: { total: number };
  images: { url: string; width?: number; height?: number }[];
  genres: string[];
  external_urls?: { spotify?: string };
};

type SpotifyTrack = {
  id: string;
  name: string;
  popularity: number;
  preview_url: string | null;
  duration_ms: number;
  explicit?: boolean;
  external_urls?: { spotify?: string };
  album: {
    id?: string;
    name: string;
    album_type?: string;
    release_date?: string;
    images: { url: string; width?: number; height?: number }[];
  };
  artists: { id: string; name: string }[];
};

type SpotifyAlbum = {
  id: string;
  label?: string;
  album_type?: string;
  release_date?: string;
  copyrights?: { text: string; type: string }[];
};

export type TrackMeta = {
  explicit: boolean | null;
  releaseDate: string | null;
  albumType: string | null;
  label: string | null;
  copyright: string | null;
};

type SpotifySearchResponse = {
  artists?: { items: SpotifyArtist[] };
  tracks?: { items: SpotifyTrack[] };
};

export type SpotifyLookupResult =
  | { type: "artist"; id: string; url?: string }
  | { type: "track"; id: string; url?: string };

const spotifyUrlPattern =
  /open\.spotify\.com\/(?<type>artist|track)\/(?<id>[a-zA-Z0-9]+)/;
const spotifyUriPattern =
  /spotify:(?<type>artist|track):(?<id>[a-zA-Z0-9]+)/;

const ensureEnv = (key: string) => {
  const value = process.env[key];
  if (!value) {
    throw new Error(`Missing required environment variable: ${key}`);
  }
  return value;
};

function normalizeLookupInput(input: string) {
  return input.trim().replace(/\s+/g, " ");
}

async function findLocalExactLookup(
  input: string,
): Promise<SpotifyLookupResult | null> {
  const normalized = normalizeLookupInput(input);
  if (normalized.length < 2) {
    return null;
  }

  const localArtist = await prisma.artist.findFirst({
    where: { name: { equals: normalized, mode: "insensitive" } },
    select: { id: true },
  });
  if (localArtist) {
    return { type: "artist", id: localArtist.id };
  }

  const localTrack = await prisma.track.findFirst({
    where: { name: { equals: normalized, mode: "insensitive" } },
    select: { id: true },
  });
  if (localTrack) {
    return { type: "track", id: localTrack.id };
  }

  return null;
}

export async function getSpotifyAppToken(forceRefresh = false) {
  if (!forceRefresh && tokenCache && tokenCache.expiresAt > Date.now()) {
    return tokenCache.accessToken;
  }

  const clientId = ensureEnv("SPOTIFY_CLIENT_ID");
  const clientSecret = ensureEnv("SPOTIFY_CLIENT_SECRET");

  const credentials = Buffer.from(`${clientId}:${clientSecret}`).toString(
    "base64",
  );

  const body = new URLSearchParams({
    grant_type: "client_credentials",
  });

  const response = await axios.post<{ access_token: string; expires_in: number }>(
    SPOTIFY_ACCOUNTS_URL,
    body.toString(),
    {
      headers: {
        Authorization: `Basic ${credentials}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
    },
  );

  tokenCache = {
    accessToken: response.data.access_token,
    expiresAt: Date.now() + response.data.expires_in * 1000 - 60 * 1000,
  };

  return tokenCache.accessToken;
}

/** 
 * Legacy auth function for compatibility.
 * Returns headers object with Authorization Bearer token.
 * @deprecated Use getSpotifyAppToken() or spotifyRequest() instead
 */
export async function auth(): Promise<{ Authorization: string }> {
  const token = await getSpotifyAppToken();
  return { Authorization: `Bearer ${token}` };
}

async function spotifyRequest<T>(
  path: string,
  config: AxiosRequestConfig = {},
  retry = true,
  attempt = 0,
): Promise<T> {
  // Create a unique key for this request (path + method + key params)
  const requestKey = `${config.method || "GET"}:${path}:${JSON.stringify(config.params || {})}`;
  
  // Check if this exact request is already in flight
  if (inFlightRequests.has(requestKey)) {
    console.log(`[spotifyRequest] Deduplicating request: ${requestKey}`);
    return inFlightRequests.get(requestKey) as Promise<T>;
  }
  
  // Create the request promise
  const requestPromise = (async () => {
    try {
      const token = await getSpotifyAppToken();
      const url = path.startsWith("http") ? path : `${SPOTIFY_API_BASE_URL}${path}`;

      // Honor global backoff window if we recently got 429
      if (rateLimitResetAt > Date.now()) {
        const waitMs = rateLimitResetAt - Date.now();
        if (waitMs > 0) {
          await new Promise((r) => setTimeout(r, waitMs));
        }
      }
      
      const response = await axios.request<T>({
        url,
        ...config,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(config.headers ?? {}),
        },
        timeout: config.timeout ?? 10000, // Increased to 10s to allow for slower responses
      });

      // Clear rate limit backoff on successful request
      if (rateLimitResetAt > 0) {
        rateLimitResetAt = 0;
      }

      return response.data;
    } catch (error: unknown) {
      if (
        retry &&
        axios.isAxiosError(error) &&
        error.response?.status === 401
      ) {
        await getSpotifyAppToken(true);
        return spotifyRequest<T>(path, config, false, attempt);
      }
      if (axios.isAxiosError(error)) {
        const status = error.response?.status ?? 0;
        
        // Handle 429 rate limit errors with more retries and better backoff
        if (status === 429) {
          const maxRetries = 5; // Increased retries for 429 errors
          if (attempt < maxRetries) {
            let delay = 2000 * (attempt + 1); // Linear backoff: 2s, 4s, 6s, 8s, 10s
            const retryAfter = error.response?.headers?.["retry-after"];
            if (retryAfter) {
              const sec = Number(retryAfter);
              if (!Number.isNaN(sec) && sec > 0) {
                    // Fully respect Retry-After header from Spotify, but cap at 30s for UX
                delay = Math.min(sec * 1000, 30000);
                console.log(`[spotifyRequest] Rate limited, waiting ${delay/1000}s as per Retry-After header`);
              }
            }
            // Cap delay at 30 seconds for better UX (Spotify's Retry-After can be up to 60s, but we cap it)
            // For critical paths, this prevents extremely long waits
            delay = Math.min(delay, 30000);
            rateLimitResetAt = Date.now() + delay;
            console.log(`[spotifyRequest] Rate limit hit, waiting ${delay/1000}s before retry (attempt ${attempt + 1}/${maxRetries})`);
            await new Promise((r) => setTimeout(r, delay));
            return spotifyRequest<T>(path, config, retry, attempt + 1);
          }
          // After max retries, throw a more descriptive error
          throw new Error(`Spotify API rate limit exceeded. Please try again in a few moments.`);
        }
        
        // Handle 5xx server errors with fewer retries
        if (status >= 500 && attempt < 3) {
          const delay = Math.min(1000 * Math.pow(2, attempt), 5000); // 1s, 2s, 4s max
          await new Promise((r) => setTimeout(r, delay));
          return spotifyRequest<T>(path, config, retry, attempt + 1);
        }
      }
      throw error;
    } finally {
      // Remove from in-flight requests when done
      inFlightRequests.delete(requestKey);
    }
  })();
  
  // Store the promise for deduplication
  inFlightRequests.set(requestKey, requestPromise);
  
  return requestPromise;
}

export async function getArtistById(artistId: string) {
  const data = await spotifyRequest<SpotifyArtist>(`/artists/${artistId}`);
  return data;
}

export async function getTrackById(trackId: string) {
  const data = await spotifyRequest<SpotifyTrack>(`/tracks/${trackId}`);
  return data;
}

export async function getAlbumById(albumId: string) {
  return spotifyRequest<SpotifyAlbum>(`/albums/${albumId}`);
}

export async function getArtistsByIds(ids: string[]): Promise<SpotifyArtist[]> {
  const out: SpotifyArtist[] = [];
  for (let i = 0; i < ids.length; i += 50) {
    const chunk = ids.slice(i, i + 50);
    const data = await spotifyRequest<{ artists: (SpotifyArtist | null)[] }>(
      `/artists?ids=${chunk.join(",")}`,
    );
    for (const artist of data.artists ?? []) {
      if (artist) out.push(artist);
    }
  }
  return out;
}

/**
 * Insert one snapshot per entity per UTC day in a single statement.
 * Used by the daily cron so full-catalogue coverage stays a handful of queries
 * instead of one round trip per row.
 */
export async function saveSnapshotsBulk(
  kind: "artist" | "track",
  rows: Array<{ id: string; popularity: number }>,
) {
  if (!rows.length) return;
  const now = new Date();
  const snapshotDay = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0, 0, 0),
  );
  const values = rows.map(
    (r) =>
      Prisma.sql`(${randomUUID()}, ${r.id}, ${r.popularity}, ${now}, ${snapshotDay})`,
  );

  if (kind === "artist") {
    await prisma.$executeRaw`
      INSERT INTO "ArtistPopularitySnapshot" ("id", "artistId", "popularity", "takenAt", "snapshotDay")
      VALUES ${Prisma.join(values)}
      ON CONFLICT ("artistId", "snapshotDay")
      DO UPDATE SET "popularity" = EXCLUDED."popularity", "takenAt" = EXCLUDED."takenAt"
    `;
  } else {
    await prisma.$executeRaw`
      INSERT INTO "TrackPopularitySnapshot" ("id", "trackId", "popularity", "takenAt", "snapshotDay")
      VALUES ${Prisma.join(values)}
      ON CONFLICT ("trackId", "snapshotDay")
      DO UPDATE SET "popularity" = EXCLUDED."popularity", "takenAt" = EXCLUDED."takenAt"
    `;
  }
}

/**
 * Update popularity/spi for many rows in one statement. Row-at-a-time updates
 * across ~2k tracks cost minutes of round trips — far past the serverless budget.
 */
export async function updatePopularityBulk(
  kind: "artist" | "track",
  rows: Array<{ id: string; popularity: number; followers?: number }>,
) {
  if (!rows.length) return;
  const now = new Date();

  if (kind === "artist") {
    const values = rows.map(
      (r) =>
        Prisma.sql`(${r.id}, ${r.popularity}::int, ${calculateSpi(r.popularity)}::double precision, ${r.followers ?? 0}::int)`,
    );
    await prisma.$executeRaw`
      UPDATE "Artist" AS a
      SET "popularity" = v.popularity,
          "spi" = v.spi,
          "followers" = v.followers,
          "updatedAt" = ${now}
      FROM (VALUES ${Prisma.join(values)}) AS v(id, popularity, spi, followers)
      WHERE a."id" = v.id
    `;
    return;
  }

  const values = rows.map(
    (r) =>
      Prisma.sql`(${r.id}, ${r.popularity}::int, ${calculateSpi(r.popularity)}::double precision)`,
  );
  await prisma.$executeRaw`
    UPDATE "Track" AS t
    SET "popularity" = v.popularity,
        "spi" = v.spi,
        "updatedAt" = ${now}
    FROM (VALUES ${Prisma.join(values)}) AS v(id, popularity, spi)
    WHERE t."id" = v.id
  `;
}

// Batch fetch (rate-limit friendly): Spotify allows up to 50 tracks / 20 albums per request.
export async function getTracksByIds(ids: string[]): Promise<SpotifyTrack[]> {
  const out: SpotifyTrack[] = [];
  for (let i = 0; i < ids.length; i += 50) {
    const chunk = ids.slice(i, i + 50);
    const data = await spotifyRequest<{ tracks: (SpotifyTrack | null)[] }>(
      `/tracks?ids=${chunk.join(",")}`,
    );
    for (const track of data.tracks ?? []) {
      if (track) out.push(track);
    }
  }
  return out;
}

export async function getAlbumsByIds(ids: string[]): Promise<SpotifyAlbum[]> {
  const out: SpotifyAlbum[] = [];
  for (let i = 0; i < ids.length; i += 20) {
    const chunk = ids.slice(i, i + 20);
    const data = await spotifyRequest<{ albums: (SpotifyAlbum | null)[] }>(
      `/albums?ids=${chunk.join(",")}`,
    );
    for (const album of data.albums ?? []) {
      if (album) out.push(album);
    }
  }
  return out;
}

function joinCopyrights(copyrights?: { text: string; type: string }[]): string | null {
  if (!copyrights?.length) return null;
  const text = copyrights.map((c) => c.text).filter(Boolean).join("\n");
  return text || null;
}

// Shared field mapping so the on-view path and the drip backfill stay consistent.
// release_date / album_type come free from the track object; label / copyright need the album.
export function mapTrackMeta(
  track: SpotifyTrack,
  album?: SpotifyAlbum | null,
): TrackMeta {
  return {
    explicit: track.explicit ?? null,
    releaseDate: track.album?.release_date ?? album?.release_date ?? null,
    albumType: track.album?.album_type ?? album?.album_type ?? null,
    label: album?.label ?? null,
    copyright: joinCopyrights(album?.copyrights),
  };
}

export async function getArtistIdFromInput(
  input: string,
): Promise<SpotifyLookupResult | null> {
  const trimmed = normalizeLookupInput(input);
  const urlMatch = trimmed.match(spotifyUrlPattern);
  if (urlMatch?.groups) {
    const type = urlMatch.groups.type as "artist" | "track";
    return {
      type,
      id: urlMatch.groups.id,
      url: trimmed,
    };
  }

  const uriMatch = trimmed.match(spotifyUriPattern);
  if (uriMatch?.groups) {
    const type = uriMatch.groups.type as "artist" | "track";
    return {
      type,
      id: uriMatch.groups.id,
      url: `https://open.spotify.com/${type}/${uriMatch.groups.id}`,
    };
  }

  // Fast local DB lookup by name first (avoids remote calls when rate-limited)
  try {
    const localMatch = await findLocalExactLookup(trimmed);
    if (localMatch) {
      return localMatch;
    }
  } catch {}

  try {
    const searchResult = await spotifyRequest<SpotifySearchResponse>(
      `/search?${new URLSearchParams({
        q: trimmed,
        type: "artist,track",
        limit: "1",
        market: "US",
      }).toString()}`,
    );

    const artistFallback = searchResult.artists?.items?.[0];
    if (artistFallback) {
      return {
        type: "artist",
        id: artistFallback.id,
        url: artistFallback.external_urls?.spotify,
      };
    }

    const trackFallback = searchResult.tracks?.items?.[0];
    if (trackFallback) {
      return {
        type: "track",
        id: trackFallback.id,
        url: trackFallback.external_urls?.spotify,
      };
    }
  } catch (err) {
    // Graceful fallback on rate limit or network error: try local DB by name
    const isRateLimitError = err instanceof Error && 
      (err.message.includes("rate limit") || err.message.includes("429"));
    
    if (isRateLimitError || axios.isAxiosError(err)) {
      try {
        // Try to find in local database as fallback
        const localMatch = await findLocalExactLookup(trimmed);
        if (localMatch) {
          return localMatch;
        }
      } catch (dbErr) {
        // If DB lookup also fails, continue to return null
      }
    }
    
    // Re-throw if it's not a rate limit error, so caller can handle it
    if (!isRateLimitError) {
      throw err;
    }
    
    return null;
  }

  return null;
}

export async function getArtistTracksAll(artistId: string) {
  const albums = await fetchArtistAlbums(artistId);
  const albumIds = Array.from(new Set(albums.map((album) => album.id)));
  const tracks: SpotifyTrack[] = [];

  for (let i = 0; i < albumIds.length; i += 5) {
    const chunk = albumIds.slice(i, i + 5);
    const albumResponses = await Promise.all(
      chunk.map((albumId) =>
        spotifyRequest<{ items: any[] }>(
          `/albums/${albumId}/tracks?limit=50&market=US`,
        ),
      ),
    );

    albumResponses.forEach((album, idx) => {
      (album.items ?? []).forEach((track: any) => {
        if (
          track?.artists?.some((artist: any) => artist.id === artistId) &&
          !tracks.find((existing) => existing.id === track.id)
        ) {
          tracks.push(track as SpotifyTrack);
        }
      });
    });

    // Continue fetching all tracks (removed 200 limit for accurate count)
    // Note: This may be slow for artists with many albums, but ensures accurate total count
  }

  return tracks;
}

async function fetchArtistAlbums(artistId: string) {
  let nextUrl: string | null = `/artists/${artistId}/albums?include_groups=album,single,compilation,appears_on&limit=50&market=US`;
  const albums: { id: string }[] = [];

  while (nextUrl) {
    const response: {
      items: { id: string }[];
      next: string | null;
    } = await spotifyRequest<{
      items: { id: string }[];
      next: string | null;
    }>(nextUrl);
    albums.push(...response.items);
    nextUrl = response.next;
  }

  return albums;
}

export async function getPopularitySnapshotsForArtist(
  artistId: string,
  limit = 90,
) {
  // Take the MOST RECENT `limit` snapshots (desc + take), then flip back to
  // chronological order for charting. Ordering asc here would cap the result at
  // the OLDEST N and silently drop recent history once an entity exceeds `limit`.
  const snapshots = await prisma.artistPopularitySnapshot.findMany({
    where: { artistId },
    orderBy: { takenAt: "desc" },
    take: limit,
  });
  return snapshots.reverse().map((s) => ({
    capturedAt: s.takenAt,
    spotifyPopularity: s.popularity,
    spi: calculateSpi(s.popularity),
  }));
}

export async function getPopularitySnapshotsForTrack(
  trackId: string,
  limit = 90,
) {
  // Most recent `limit` snapshots, returned oldest-first for charting. See the
  // artist variant above for why asc + take is wrong.
  const snapshots = await prisma.trackPopularitySnapshot.findMany({
    where: { trackId },
    orderBy: { takenAt: "desc" },
    take: limit,
  });
  return snapshots.reverse().map((s) => ({
    capturedAt: s.takenAt,
    spotifyPopularity: s.popularity,
    spi: calculateSpi(s.popularity),
  }));
}

export async function saveSnapshot(params: {
  artistId?: string;
  trackId?: string;
  spotifyPopularity: number;
  spi: number;
}) {
  const now = new Date();
  const snapshotDay = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0, 0, 0),
  );

  if (params.artistId) {
    await prisma.$executeRaw`
      INSERT INTO "ArtistPopularitySnapshot" (
        "id",
        "artistId",
        "popularity",
        "takenAt",
        "snapshotDay"
      )
      VALUES (
        ${randomUUID()},
        ${params.artistId},
        ${params.spotifyPopularity},
        ${now},
        ${snapshotDay}
      )
      ON CONFLICT ("artistId", "snapshotDay")
      DO UPDATE SET
        "popularity" = EXCLUDED."popularity",
        "takenAt" = EXCLUDED."takenAt"
    `;
  } else if (params.trackId) {
    await prisma.$executeRaw`
      INSERT INTO "TrackPopularitySnapshot" (
        "id",
        "trackId",
        "popularity",
        "takenAt",
        "snapshotDay"
      )
      VALUES (
        ${randomUUID()},
        ${params.trackId},
        ${params.spotifyPopularity},
        ${now},
        ${snapshotDay}
      )
      ON CONFLICT ("trackId", "snapshotDay")
      DO UPDATE SET
        "popularity" = EXCLUDED."popularity",
        "takenAt" = EXCLUDED."takenAt"
    `;
  } else {
    throw new Error("Either artistId or trackId is required.");
  }
}

export function calculateSpi(popularity: number) {
  return Math.round((popularity / 100) * 1000) / 10;
}

/** 获取最高分辨率的图片URL */
export function topImage(images?: { url: string; width?: number; height?: number }[]): string | undefined {
  if (!images || !images.length) return undefined;
  // 取分辨率最高的（按width排序）
  return [...images].sort((a, b) => (b.width ?? 0) - (a.width ?? 0))[0]?.url;
}

/** Top 10 tracks for an artist (using Spotify's top-tracks endpoint) */
export type UTrack = {
  id: string;
  name: string;
  popularity: number; // used as SPI
  artistId: string;
  artistName: string;
  imageUrl: string;
  duration_ms: number;
  albumId: string;
  albumName: string;
};

export async function upsertTrackFromTopTrack(track: UTrack, artistId?: string) {
  const owningArtistId = artistId ?? track.artistId;
  if (!owningArtistId) {
    throw new Error("Missing artistId for top track upsert");
  }

  return prisma.track.upsert({
    where: { id: track.id },
    create: {
      id: track.id,
      name: track.name,
      artistId: owningArtistId,
      album: track.albumName,
      imageUrl: track.imageUrl || null,
      previewUrl: null,
      spotifyUrl: `https://open.spotify.com/track/${track.id}`,
      durationMs: track.duration_ms,
      popularity: track.popularity,
      spi: calculateSpi(track.popularity),
    },
    update: {
      name: track.name,
      artistId: owningArtistId,
      album: track.albumName,
      imageUrl: track.imageUrl || null,
      durationMs: track.duration_ms,
      popularity: track.popularity,
      spi: calculateSpi(track.popularity),
      updatedAt: new Date(),
    },
  });
}

export async function getArtistTopTracks(artistId: string): Promise<UTrack[]> {
  const data = await spotifyRequest<{ tracks: any[] }>(
    `/artists/${artistId}/top-tracks?market=US`
  );

  const tracks = (data.tracks ?? []).map((t) => ({
    id: t.id,
    name: t.name,
    popularity: t.popularity ?? 0,
    artistId: t.artists?.[0]?.id ?? "",
    artistName: t.artists?.[0]?.name ?? "",
    imageUrl: topImage(t.album?.images) ?? "",
    duration_ms: t.duration_ms ?? 0,
    albumId: t.album?.id ?? "",
    albumName: t.album?.name ?? "",
  }));

  tracks.sort((a, b) => b.popularity - a.popularity);
  return tracks.slice(0, 10);
}

export async function recordArtistFromSpotify(artistId: string) {
  const artist = await getArtistById(artistId);
  const imageUrl = topImage(artist.images);
  return prisma.artist.upsert({
    where: { id: artist.id },
    create: {
      id: artist.id,
      name: artist.name,
      genres: artist.genres,
      followers: artist.followers?.total ?? 0,
      popularity: artist.popularity,
      spi: calculateSpi(artist.popularity),
      imageUrl,
      spotifyUrl: artist.external_urls?.spotify,
    },
    update: {
      name: artist.name,
      genres: artist.genres,
      followers: artist.followers?.total ?? 0,
      popularity: artist.popularity,
      spi: calculateSpi(artist.popularity),
      imageUrl,
      spotifyUrl: artist.external_urls?.spotify,
      updatedAt: new Date(),
    },
  });
}

export async function recordTrackFromSpotify(trackId: string, artistId?: string) {
  const track = await getTrackById(trackId);

  // Resolve the owning artist without breaking the Track.artistId foreign key.
  // Prefer an explicit id, then the row we already store (guaranteed to satisfy
  // the FK), and only then Spotify's primary artist — which is frequently an
  // artist we have never indexed (collabs, "various artists" style credits).
  let owningArtistId = artistId;
  if (!owningArtistId) {
    const existing = await prisma.track.findUnique({
      where: { id: trackId },
      select: { artistId: true },
    });
    owningArtistId = existing?.artistId ?? track.artists?.[0]?.id;
  }
  if (!owningArtistId) {
    throw new Error(`Cannot resolve owning artist for track ${trackId}`);
  }
  // Make sure the artist row exists, otherwise the upsert below trips the FK.
  const artistExists = await prisma.artist.findUnique({
    where: { id: owningArtistId },
    select: { id: true },
  });
  if (!artistExists) {
    await recordArtistFromSpotify(owningArtistId);
  }

  const imageUrl = topImage(track.album?.images);

  // Single-track, user-triggered path: one extra album request is safe (no burst).
  // Bulk paths (top-tracks) skip this and let the drip backfill fill label/copyright.
  const album = track.album?.id
    ? await getAlbumById(track.album.id).catch(() => null)
    : null;
  const meta = mapTrackMeta(track, album);
  const now = new Date();

  return prisma.track.upsert({
    where: { id: track.id },
    create: {
      id: track.id,
      name: track.name,
      artistId: owningArtistId,
      album: track.album?.name,
      imageUrl,
      previewUrl: track.preview_url,
      spotifyUrl: track.external_urls?.spotify,
      durationMs: track.duration_ms,
      popularity: track.popularity,
      spi: calculateSpi(track.popularity),
      explicit: meta.explicit,
      releaseDate: meta.releaseDate,
      albumType: meta.albumType,
      label: meta.label,
      copyright: meta.copyright,
      metaSyncedAt: now,
    },
    update: {
      name: track.name,
      artistId: owningArtistId,
      album: track.album?.name,
      imageUrl,
      previewUrl: track.preview_url,
      spotifyUrl: track.external_urls?.spotify,
      durationMs: track.duration_ms,
      popularity: track.popularity,
      spi: calculateSpi(track.popularity),
      explicit: meta.explicit,
      releaseDate: meta.releaseDate,
      albumType: meta.albumType,
      label: meta.label,
      copyright: meta.copyright,
      metaSyncedAt: now,
      updatedAt: now,
    },
  });
}

export async function refreshSnapshotsForArtist(artistId: string) {
  const artist = await recordArtistFromSpotify(artistId);
  await saveSnapshot({
    artistId: artist.id,
    spotifyPopularity: artist.popularity ?? 0,
    spi: artist.spi ?? calculateSpi(artist.popularity ?? 0),
  });
}

export async function refreshSnapshotsForTrack(trackId: string) {
  const track = await recordTrackFromSpotify(trackId);
  await saveSnapshot({
    trackId: track.id,
    spotifyPopularity: track.popularity ?? 0,
    spi: track.spi ?? calculateSpi(track.popularity ?? 0),
  });
}
