const SUBMITTED_RETENTION_DAYS = 180;
const BATCH_SIZE = 100;
const MAX_BATCHES_PER_RUN = 20;

// object_key is UNIQUE and NOT NULL. A per-candidate tombstone acknowledges
// deletion without losing the receipt or requiring a migration for old rows.
export async function deleteTerminalAudio(env, samples) {
  if (!samples.length) return;
  await env.CORPUS.delete(samples.map((sample) => sample.object_key));
  await env.DB.batch(samples.map((sample) => env.DB.prepare(
    `UPDATE samples SET object_key = 'deleted/' || candidate_id
     WHERE candidate_id = ? AND object_key = ? AND status IN ('rejected', 'withdrawn')`,
  ).bind(sample.candidate_id, sample.object_key)));
}

export async function cleanupExpiredSubmitted(env, nowMs = Date.now()) {
  const cutoff = new Date(nowMs - SUBMITTED_RETENTION_DAYS * 86_400_000).toISOString();
  const changedAt = new Date(nowMs).toISOString();
  let removed = 0;
  for (let batch = 0; batch < MAX_BATCHES_PER_RUN; batch += 1) {
    const rows = await env.DB.prepare(
      `SELECT candidate_id, object_key, status FROM samples
       WHERE (status = 'submitted' AND created_at < ?)
          OR (status IN ('rejected', 'withdrawn') AND object_key NOT LIKE 'deleted/%')
       ORDER BY created_at, candidate_id LIMIT ?`,
    ).bind(cutoff, BATCH_SIZE).all();
    const samples = rows.results || [];
    if (!samples.length) break;
    const terminal = samples.filter((sample) => sample.status !== 'submitted');
    const expired = samples.filter((sample) => sample.status === 'submitted');
    if (expired.length) {
      const results = await env.DB.batch(expired.map((sample) => env.DB.prepare(
        `UPDATE samples SET status = 'rejected', updated_at = ?, rejected_at = ?,
           rejection_reason = 'expired-unverified', original_text = '', corrected_text = ''
         WHERE candidate_id = ? AND status = 'submitted' AND created_at < ?`,
      ).bind(changedAt, changedAt, sample.candidate_id, cutoff)));
      terminal.push(...expired.filter((_, index) => results[index].meta.changes === 1));
    }
    await deleteTerminalAudio(env, terminal);
    removed += terminal.length;
  }
  return removed;
}

export { SUBMITTED_RETENTION_DAYS };
