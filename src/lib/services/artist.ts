import { prisma } from "@/lib/prisma";
import { ensureArtistRecord } from "@/lib/services/catalog";
import {
  getPopularitySnapshotsForArtist,
  calculateSpi,
  getArtistById,
  getArtistTopTracks,
  topImage,
  recordTrackFromSpotify,
} from "@/lib/spotify";
import type { Artist } from "@prisma/client";

const artistSyncInFlight = new Set<string>();
const trackSyncInFlight = new Set<string>();
const artistSyncCooldown = new Map<string, number>();
const trackSyncCooldown = new Map<string, number>();
const SYNC_COOLDOWN_MS = 5 * 60 * 1000;

function logBackgroundFailure(scope: string, error: unknown, metadata?: Record<string, unknown>) {
  console.warn(`[artist-service] ${scope}`, {
    error: error instanceof Error ? error.message : String(error),
    ...(metadata ?? {}),
  });
}

export async function getArtistDetail(params: {
  artistId: string;
  page?: number;
  pageSize?: number;
}) {
  const { artistId } = params;

  try {
    // First, try to get artist from DB (fast, no API call)
    const artist = await prisma.artist.findUnique({ where: { id: artistId } });
    
    // Fetch snapshots from DB (no API call)
    const snapshots = await getPopularitySnapshotsForArtist(artistId, 120).catch((err) => {
      console.error("[getArtistDetail] Error fetching snapshots:", err);
      return [];
    });
    
    let ensuredArtist: Artist | (Artist & { spotifyUrl?: string }) | null = artist;
    const wasCreated = !artist;
    let artistStored = !!artist;

    if (!ensuredArtist) {
      // Immediately return placeholder to avoid blocking SSR
      ensuredArtist = createPlaceholderArtist(artistId);
      artistStored = false;
      scheduleArtistSync(artistId);
    }

    // Smart caching: Only fetch top tracks from Spotify if:
    // 1. We don't have enough tracks in DB, OR
    // 2. The artist was just created (first time), OR
    // 3. The tracks in DB are older than 1 hour
    let topTracks: any[] = [];
    const dbTracks = await prisma.track.findMany({
      where: { artistId },
      take: 10,
      orderBy: { popularity: "desc" },
    }).catch((err) => {
      logBackgroundFailure("load_cached_tracks_failed", err, { artistId });
      return [];
    });
    
    // Increase cache time to 6 hours for production (reduces API calls significantly)
    const CACHE_DURATION_MS = 6 * 60 * 60 * 1000; // 6 hours
    const shouldRefreshTracks =
      artistStored &&
      (wasCreated ||
        dbTracks.length < 5 ||
        (dbTracks[0]?.updatedAt &&
          new Date().getTime() - dbTracks[0].updatedAt.getTime() > CACHE_DURATION_MS));
    
    if (shouldRefreshTracks) {
      // Only call API if we need fresh data
      // Add timeout to avoid long waits on rate limits
      try {
        const tracksPromise = getArtistTopTracks(artistId);
        const tracksTimeoutPromise = new Promise<never>((_, reject) => {
          setTimeout(() => reject(new Error("Top tracks timeout")), 8000); // 8s timeout
        });
        
        topTracks = await Promise.race([tracksPromise, tracksTimeoutPromise]);
      } catch (err) {
        console.error("[getArtistDetail] Error fetching top tracks, using DB cache:", err);
        // Use DB tracks as fallback
        if (dbTracks.length > 0) {
          topTracks = dbTracks.map((t) => ({
            id: t.id,
            name: t.name,
            popularity: t.popularity ?? 0,
            artistId: t.artistId,
            artistName: ensuredArtist?.name ?? "",
            imageUrl: t.imageUrl ?? "",
            duration_ms: t.durationMs ?? 0,
            albumId: "",
            albumName: t.album ?? "",
          }));
        }
      }
    } else if (!artistStored && dbTracks.length === 0) {
      // No cached tracks yet; schedule a background sync
      scheduleTopTracksSync(artistId);
    } else {
      // Use cached tracks from DB (no API call)
      console.log(`[getArtistDetail] Using cached tracks from DB for artist ${artistId}`);
      topTracks = dbTracks.map((t) => ({
        id: t.id,
        name: t.name,
        popularity: t.popularity ?? 0,
        artistId: t.artistId,
        artistName: ensuredArtist?.name ?? "",
        imageUrl: t.imageUrl ?? "",
        duration_ms: t.durationMs ?? 0,
        albumId: "",
        albumName: t.album ?? "",
      }));
    }

    // If artist exists but has no imageUrl, refresh from Spotify (async, don't block)
    if (artistStored && ensuredArtist && !ensuredArtist.imageUrl) {
      getArtistById(artistId)
        .then((spotifyArtist) => {
          const imageUrl = topImage(spotifyArtist.images);
          if (imageUrl) {
            return prisma.artist.update({
              where: { id: artistId },
              data: { imageUrl },
            });
          }
          return null;
        })
        .catch((err) => {
          logBackgroundFailure("refresh_artist_image_failed", err, { artistId });
        });
    }

    // Save top tracks to database asynchronously (don't block page load)
    // Only save if we fetched fresh data from Spotify (not from cache)
    if (artistStored && shouldRefreshTracks && topTracks.length > 0) {
      Promise.all(
        topTracks.map((track) =>
          recordTrackFromSpotify(track.id, artistId).catch((err) => {
            logBackgroundFailure("persist_top_track_failed", err, {
              artistId,
              trackId: track.id,
            });
          }),
        )
      ).catch((err) => {
        logBackgroundFailure("persist_top_tracks_batch_failed", err, { artistId });
      });
    }

    // Determine indexing status without calling heavy Spotify track listing APIs
    const hasAnyTracks = topTracks.length > 0 || dbTracks.length > 0;
    const hasSnapshots = snapshots.length > 0;
    const isFirstIndexed = wasCreated && !hasSnapshots && !hasAnyTracks;
    const isComputing = !wasCreated && (!artistStored || (!hasSnapshots && !hasAnyTracks));

    // On first discovery, enqueue an ingest request for cron to process later
    if (artistStored && wasCreated) {
      prisma.eventLog
        .create({ data: { type: "ingest_request", artistId, input: "auto_first_view" } })
        .catch((err) => {
          logBackgroundFailure("enqueue_ingest_request_failed", err, { artistId });
        });
    }

    // If no snapshots exist, create one from current popularity
    if (
      artistStored &&
      snapshots.length === 0 &&
      ensuredArtist?.popularity !== null &&
      ensuredArtist?.popularity !== undefined
    ) {
      // Create snapshot asynchronously (don't block page load)
      const { saveSnapshot } = await import("@/lib/spotify");
      saveSnapshot({
        artistId: ensuredArtist.id,
        spotifyPopularity: ensuredArtist.popularity,
        spi: ensuredArtist.spi ?? calculateSpi(ensuredArtist.popularity),
      }).catch((err) => {
        logBackgroundFailure("seed_initial_artist_snapshot_failed", err, { artistId });
      });
    }

    // Build the table from BOTH sources. Spotify's top-tracks endpoint reflects
    // its own US-market ranking, so on its own it silently omits tracks we
    // actively track — including, frequently, the highest scoring one. Merge our
    // catalogue with Spotify's list, de-dupe by track id, and order by SPI so the
    // table matches the number it claims to be sorted by.
    // Different releases of the same song (single vs album cut) are genuinely
    // distinct Spotify tracks with distinct scores, so both are kept; the album
    // column tells them apart.
    const catalogTracks = await prisma.track
      .findMany({
        where: { artistId },
        orderBy: { spi: "desc" },
        take: 100,
      })
      .catch((err) => {
        logBackgroundFailure("load_catalog_tracks_failed", err, { artistId });
        return [];
      });

    const merged = new Map<string, any>();
    for (const t of catalogTracks) {
      merged.set(t.id, {
        id: t.id,
        name: t.name,
        artistId: t.artistId,
        album: t.album,
        previewUrl: t.previewUrl ?? undefined,
        spotifyUrl: t.spotifyUrl ?? `https://open.spotify.com/track/${t.id}`,
        durationMs: t.durationMs ?? 0,
        popularity: t.popularity ?? 0,
        spi: t.spi ?? calculateSpi(t.popularity ?? 0),
        imageUrl: t.imageUrl ?? undefined,
        createdAt: t.createdAt,
        updatedAt: t.updatedAt,
      });
    }
    for (const t of topTracks) {
      if (merged.has(t.id)) continue; // stored row already carries fresher fields
      merged.set(t.id, {
        id: t.id,
        name: t.name,
        artistId: t.artistId,
        album: t.albumName,
        previewUrl: undefined,
        spotifyUrl: `https://open.spotify.com/track/${t.id}`,
        durationMs: t.duration_ms,
        popularity: t.popularity,
        spi: calculateSpi(t.popularity),
        imageUrl: t.imageUrl,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
    }

    const allTracks = Array.from(merged.values()).sort(
      (a, b) => (b.spi ?? 0) - (a.spi ?? 0),
    );

    // Tracks we already hold are the ones being actively followed, so they keep
    // their seat even when Spotify's hits outscore them — a promoted release
    // sitting at #11 behind an artist's back catalogue is exactly the case this
    // table exists to show. Spotify-only entries fill whatever slots remain.
    const trackedIds = new Set(catalogTracks.map((t) => t.id));
    const trackedRows = allTracks.filter((t) => trackedIds.has(t.id)).slice(0, 30);
    const otherRows = allTracks.filter((t) => !trackedIds.has(t.id));
    const slots = Math.max(10, trackedRows.length);
    const tracks = [...trackedRows, ...otherRows]
      .slice(0, slots)
      .sort((a, b) => (b.spi ?? 0) - (a.spi ?? 0)) as any[];

    return {
      artist: ensuredArtist,
      stats: {
        followers: ensuredArtist?.followers ?? 0,
        popularity: ensuredArtist?.popularity ?? 0,
        spi: ensuredArtist?.spi ?? calculateSpi(ensuredArtist?.popularity ?? 0),
        isFirstIndexed,
        isComputing,
      },
      tracks,
      snapshots,
      pagination: {
        page: 1,
        pageSize: 10,
        total: allTracks.length, // every track we know about, not just the shown page
        totalPages: 1,
      },
    };
  } catch (err) {
    // Graceful fallback when DB is not reachable: fetch directly from Spotify
    const [artist, topTracks] = await Promise.all([
      getArtistById(artistId),
      getArtistTopTracks(artistId),
    ]);

    const tracks = topTracks.map((t) => ({
      id: t.id,
      name: t.name,
      artistId: t.artistId,
      album: t.albumName,
      previewUrl: undefined,
      spotifyUrl: `https://open.spotify.com/track/${t.id}`,
      durationMs: t.duration_ms,
      popularity: t.popularity,
      spi: calculateSpi(t.popularity),
      imageUrl: t.imageUrl,
      createdAt: new Date(),
      updatedAt: new Date(),
    })) as any[];

    return {
      artist: {
        id: artist.id,
        name: artist.name,
        imageUrl: topImage(artist.images),
        followers: artist.followers?.total ?? 0,
        popularity: artist.popularity ?? 0,
        spi: calculateSpi(artist.popularity ?? 0),
        genres: artist.genres ?? [],
      } as any,
      stats: {
        followers: artist.followers?.total ?? 0,
        popularity: artist.popularity ?? 0,
        spi: calculateSpi(artist.popularity ?? 0),
        isFirstIndexed: false,
        isComputing: false,
      },
      tracks,
      snapshots: [],
      pagination: {
        page: 1,
        pageSize: 10,
        total: topTracks.length,
        totalPages: 1,
      },
    };
  }
}

function createPlaceholderArtist(id: string): Artist {
  return {
    id,
    name: "Unknown Artist",
    imageUrl: null,
    followers: 0,
    popularity: 0,
    spi: 0,
    genres: [],
    spotifyUrl: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  } as Artist;
}

function scheduleArtistSync(artistId: string) {
  const now = Date.now();
  const cooldownUntil = artistSyncCooldown.get(artistId) ?? 0;
  if (artistSyncInFlight.has(artistId) || cooldownUntil > now) {
    return;
  }
  artistSyncInFlight.add(artistId);
  setTimeout(async () => {
    try {
      await ensureArtistRecord(artistId);
      console.log(`[artist-sync] Stored artist ${artistId}`);
      artistSyncCooldown.set(artistId, Date.now() + 60_000);
    } catch (err) {
      console.error(`[artist-sync] Artist sync failed for ${artistId}`, err);
      artistSyncCooldown.set(artistId, Date.now() + SYNC_COOLDOWN_MS);
    } finally {
      artistSyncInFlight.delete(artistId);
    }
  }, 0);
}

function scheduleTopTracksSync(artistId: string) {
  const now = Date.now();
  const cooldownUntil = trackSyncCooldown.get(artistId) ?? 0;
  if (trackSyncInFlight.has(artistId) || cooldownUntil > now) {
    return;
  }
  trackSyncInFlight.add(artistId);
  setTimeout(async () => {
    try {
      scheduleArtistSync(artistId);
      const tracks = await getArtistTopTracks(artistId);
      await Promise.all(
        tracks.map((track) =>
          recordTrackFromSpotify(track.id, artistId).catch((err) => {
            logBackgroundFailure("background_track_sync_failed", err, {
              artistId,
              trackId: track.id,
            });
          }),
        ),
      );
      console.log(`[track-sync] Stored top tracks for ${artistId}`);
      trackSyncCooldown.set(artistId, Date.now() + 60_000);
    } catch (err) {
      console.error(`[track-sync] Top tracks sync failed for ${artistId}`, err);
      trackSyncCooldown.set(artistId, Date.now() + SYNC_COOLDOWN_MS);
    } finally {
      trackSyncInFlight.delete(artistId);
    }
  }, 0);
}
