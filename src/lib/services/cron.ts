import { prisma } from "@/lib/prisma";
import {
  getArtistsByIds,
  getTracksByIds,
  saveSnapshotsBulk,
  updatePopularityBulk,
} from "@/lib/spotify";

const CRON_LOCK_TTL_MS = 30 * 60 * 1000; // 30 minutes
const SPOTIFY_BATCH = 50; // Spotify allows 50 ids per artists/tracks request
// Stop starting new chunks past this point so the run always finishes cleanly
// inside the serverless budget. Whatever is left is picked up next run via the
// cursor below, so coverage rotates instead of starving the tail of the table.
const TIME_BUDGET_MS = 45 * 1000;
const TRACK_CURSOR_EVENT = "cron_track_cursor";

async function readTrackCursor(): Promise<string> {
  const row = await prisma.eventLog
    .findFirst({ where: { type: TRACK_CURSOR_EVENT }, orderBy: { createdAt: "desc" } })
    .catch(() => null);
  return row?.input ?? "";
}

async function writeTrackCursor(cursor: string) {
  await prisma.eventLog
    .create({ data: { type: TRACK_CURSOR_EVENT, input: cursor } })
    .catch(() => {/* cursor is an optimisation, never fail the run over it */});
  // Keep only the newest cursor row around.
  await prisma.eventLog
    .deleteMany({
      where: { type: TRACK_CURSOR_EVENT, createdAt: { lt: new Date(Date.now() - 60_000) } },
    })
    .catch(() => {});
}

/**
 * Acquire a simple lock using EventLog to prevent concurrent cron execution
 */
async function acquireLock(): Promise<boolean> {
  try {
    // Check if there's an active lock (created within last 30 minutes)
    const lockCutoff = new Date(Date.now() - CRON_LOCK_TTL_MS);
    const existingLock = await prisma.eventLog.findFirst({
      where: {
        type: "cron_lock",
        createdAt: { gte: lockCutoff },
      },
      orderBy: { createdAt: "desc" },
    });

    if (existingLock) {
      return false; // Lock already exists
    }

    // Create lock
    await prisma.eventLog.create({
      data: {
        type: "cron_lock",
        input: `lock_${Date.now()}`,
      },
    });

    return true;
  } catch (err) {
    console.error("Failed to acquire lock:", err);
    return false;
  }
}

/**
 * Release lock by creating an unlock event
 */
async function releaseLock() {
  try {
    await prisma.eventLog.create({
      data: {
        type: "cron_unlock",
        input: `unlock_${Date.now()}`,
      },
    });
  } catch (err) {
    console.error("Failed to release lock:", err);
  }
}

/**
 * Log cron execution summary to EventLog
 */
/** Collapse errors to "message × count" so a systemic failure is obvious at a glance. */
function summarizeErrors(errors: Array<{ error: string }>, max = 3) {
  const counts = new Map<string, number>();
  for (const { error } of errors) {
    const key = error.split("\n")[0].slice(0, 160);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return Array.from(counts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, max)
    .map(([message, count]) => `${count}× ${message}`);
}

async function logCronExecution(summary: {
  processed: number;
  success: number;
  failed: number;
  durationMs: number;
  trackProcessed?: number;
  trackSuccess?: number;
  trackFailed?: number;
  trackSweepComplete?: boolean;
  error?: string;
  artistErrorSamples?: string[];
  trackErrorSamples?: string[];
}) {
  try {
    await prisma.eventLog.create({
      data: {
        type: "cron_execution",
        input: JSON.stringify(summary),
      },
    });
  } catch (err) {
    console.error("Failed to log cron execution:", err);
  }
}

export async function runSnapshotCron() {
  const startTime = Date.now();

  // Try to acquire lock
  const hasLock = await acquireLock();
  if (!hasLock) {
    const error = "Another cron job is already running or recently completed";
    await logCronExecution({
      processed: 0,
      success: 0,
      failed: 0,
      durationMs: Date.now() - startTime,
      error,
    });
    throw new Error(error);
  }

  try {
    // First, process any queued ingest requests (from first-time views)
    const requests = await prisma.eventLog.findMany({
      where: { type: "ingest_request" },
      orderBy: { createdAt: "asc" },
      take: 100,
    });
    const requestedArtistIds = Array.from(new Set(requests.map((r) => r.artistId).filter(Boolean) as string[]));

    // Then, process the rest of artists as a fallback sweep
    const artists = await prisma.artist.findMany({
      select: { id: true },
      orderBy: { updatedAt: "asc" },
    });

    const results: string[] = [];
    const errors: Array<{ artistId: string; error: string }> = [];

    // Process requested artists first
    const queue = [
      ...requestedArtistIds.map((id) => ({ id })),
      ...artists.filter((a) => !requestedArtistIds.includes(a.id)),
    ];

    // Batched: 50 artists per Spotify request + one bulk snapshot insert per chunk,
    // so covering the whole roster costs ~ids/50 requests instead of one each.
    const storedArtists = await prisma.artist.findMany({
      select: { id: true, popularity: true },
    });
    const storedArtistPop = new Map(storedArtists.map((a) => [a.id, a.popularity]));

    for (let i = 0; i < queue.length; i += SPOTIFY_BATCH) {
      const chunk = queue.slice(i, i + SPOTIFY_BATCH).map((a) => a.id);
      try {
        const fetched = await getArtistsByIds(chunk);
        const rows = fetched
          .filter((a) => typeof a.popularity === "number")
          .map((a) => ({ id: a.id, popularity: a.popularity }));
        await saveSnapshotsBulk("artist", rows);

        // Keep the stored row fresh only when the score actually moved.
        await updatePopularityBulk(
          "artist",
          fetched
            .filter((a) => storedArtistPop.get(a.id) !== a.popularity)
            .map((a) => ({
              id: a.id,
              popularity: a.popularity,
              followers: a.followers?.total ?? 0,
            })),
        );
        results.push(...fetched.map((a) => a.id));
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        chunk.forEach((id) => errors.push({ artistId: id, error }));
        console.error(`Failed to process artist chunk at ${i}:`, error);
      }
    }

    // Cleanup processed ingest requests
    if (requestedArtistIds.length) {
      await prisma.eventLog.deleteMany({
        where: { type: "ingest_request", artistId: { in: requestedArtistIds } },
      }).catch((err) => {
        console.warn("Failed to cleanup ingest requests:", err);
      });
    }

    // Snapshot the ENTIRE track catalogue. Previously this was capped at the 150
    // most-recently-viewed tracks, so ~96% of the library silently stopped
    // accumulating history. Batching makes full coverage *cheaper* than the old
    // per-track loop: ~ids/50 Spotify requests instead of one per track.
    // Resume where the previous run stopped so a partial run never starves the
    // tail of the table; wrap back to the start once the sweep completes.
    const cursor = await readTrackCursor();
    const ordered = await prisma.track.findMany({
      select: { id: true, popularity: true },
      orderBy: { id: "asc" },
    });
    const startIdx = cursor ? ordered.findIndex((t) => t.id > cursor) : 0;
    const storedTracks =
      startIdx > 0
        ? [...ordered.slice(startIdx), ...ordered.slice(0, startIdx)]
        : ordered;
    const trackIds = storedTracks.map((t) => t.id);
    const storedTrackPop = new Map(storedTracks.map((t) => [t.id, t.popularity]));

    const trackResults: string[] = [];
    const trackErrors: Array<{ trackId: string; error: string }> = [];
    let lastProcessedId = "";
    let trackBudgetHit = false;

    for (let i = 0; i < trackIds.length; i += SPOTIFY_BATCH) {
      if (Date.now() - startTime > TIME_BUDGET_MS) {
        trackBudgetHit = true;
        break;
      }
      const chunk = trackIds.slice(i, i + SPOTIFY_BATCH);
      lastProcessedId = chunk[chunk.length - 1];
      try {
        const fetched = await getTracksByIds(chunk);
        const rows = fetched
          .filter((t) => typeof t.popularity === "number")
          .map((t) => ({ id: t.id, popularity: t.popularity }));
        await saveSnapshotsBulk("track", rows);

        // Only touch rows whose score changed. Note: no album lookup here, so
        // label/copyright/metaSyncedAt are deliberately left to the backfill job.
        await updatePopularityBulk(
          "track",
          fetched
            .filter((t) => storedTrackPop.get(t.id) !== t.popularity)
            .map((t) => ({ id: t.id, popularity: t.popularity })),
        );
        trackResults.push(...fetched.map((t) => t.id));
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        chunk.forEach((id) => trackErrors.push({ trackId: id, error }));
        console.error(`Failed to process track chunk at ${i}:`, error);
      }
    }

    // Remember where to resume (empty = full sweep completed, start over).
    await writeTrackCursor(trackBudgetHit ? lastProcessedId : "");

    const durationMs = Date.now() - startTime;
    const summary = {
      trackSweepComplete: !trackBudgetHit,
      processed: artists.length,
      success: results.length,
      failed: errors.length,
      durationMs,
      trackProcessed: trackIds.length,
      trackSuccess: trackResults.length,
      trackFailed: trackErrors.length,
      // Record WHY things failed. Counts alone hid a 100% track failure for 24 days.
      artistErrorSamples: errors.length ? summarizeErrors(errors) : undefined,
      trackErrorSamples: trackErrors.length ? summarizeErrors(trackErrors) : undefined,
      error:
        [
          errors.length ? `${errors.length} artists failed` : "",
          trackErrors.length ? `${trackErrors.length} tracks failed` : "",
        ]
          .filter(Boolean)
          .join("; ") || undefined,
    };

    // Log execution summary
    await logCronExecution(summary);

    return {
      processed: results.length,
      artistIds: results,
      errors: errors.length > 0 ? errors : undefined,
      durationMs,
    };
  } finally {
    // Always release lock
    await releaseLock();
  }
}
