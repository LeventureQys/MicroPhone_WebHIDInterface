/**
 * 二期 · 词源取证合并（任务书 §3C、§6 交付表的 research 两项）。
 *
 * 输入：`research/_raw/{role,timbre,style}-voice.jsonl`（三路检索的原始记录）
 * 输出：`research/sources.jsonl`（每个来源一行，可回查 URL 与逐字引文）
 *       `research/voice-styles.jsonl`（每张词卡一行，含六类口令种子与契约决定）
 *
 * 只做合并、去重、口径归一与"能不能用"的判定；不改动任何原始记录。
 *
 *   node --disable-warning=ExperimentalWarning --disable-warning=MODULE_TYPELESS_PACKAGE_JSON \
 *        --import ./tools/voice/register-loader.mjs "…/二期交付/tools/research.mjs"
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { OUT, REPO } from './lib/repo.mjs';
import { CARDS } from './gen/c.mjs';

const RAW = path.join(OUT, 'research', '_raw');
const DEST = path.join(OUT, 'research');
const RETRIEVED_AT = '2026-12-02';
const RECENT_CUTOFF = '2025-12-02';

/** 允许的可调维度（13 个 tune 目标 + 9 个开关），其余一律不认 */
const ALLOWED_DIMS = new Set([
  'brightness', 'warmth', 'lowEnd', 'muddiness', 'clarity', 'sibilance', 'harshness',
  'noiseFloor', 'compression', 'loudness', 'gate', 'limiter', 'rgbMode',
  'mute', 'monitor', 'multiband', 'signalMute',
]);

const files = ['role-voice.jsonl', 'timbre-voice.jsonl', 'style-voice.jsonl'];
const raw = [];
for (const file of files) {
  const p = path.join(RAW, file);
  const rows = readFileSync(p, 'utf8').split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line));
  for (const row of rows) raw.push({ ...row, _file: file });
}

// ---------------------------------------------------------------- 合并词卡
const byTerm = new Map();
for (const card of raw) {
  const term = card.term;
  if (!byTerm.has(term)) {
    byTerm.set(term, { ...card, sources: [...(card.sources ?? [])], _files: [card._file] });
    continue;
  }
  const acc = byTerm.get(term);
  acc._files.push(card._file);
  // 同词在两个文件里出现（电台腔）：来源按 dedup_key 合并，不重复计数
  const seen = new Set(acc.sources.map((s) => s.dedup_key ?? s.url));
  for (const s of card.sources ?? []) {
    const key = s.dedup_key ?? s.url;
    if (seen.has(key)) continue;
    seen.add(key);
    acc.sources.push(s);
  }
  // 感受维度取并集
  acc.adjustable_dimensions = [...new Set([...(acc.adjustable_dimensions ?? []), ...(card.adjustable_dimensions ?? [])])];
  acc.confusables = [...new Set([...(acc.confusables ?? []), ...(card.confusables ?? [])])];
  acc.synonyms = [...new Set([...(acc.synonyms ?? []), ...(card.synonyms ?? [])])];
  acc.non_dsp_attributes = [...new Set([...(acc.non_dsp_attributes ?? []), ...(card.non_dsp_attributes ?? [])])];
  acc.unreachable = [...(acc.unreachable ?? []), ...(card.unreachable ?? [])];
  if (card.asr_verdict) {
    acc.asr_verdict = card.asr_verdict;
    acc.asr_candidate_of = card.asr_candidate_of;
    acc.asr_evidence = card.asr_evidence;
  }
}

// ---------------------------------------------------------------- 来源索引
const sourceRows = [];
const seenSource = new Set();
for (const [term, card] of byTerm) {
  for (const [i, s] of (card.sources ?? []).entries()) {
    const uid = `${term}#${s.source_id ?? i}`;
    if (seenSource.has(uid)) continue;
    seenSource.add(uid);
    const dated = s.visible_date && s.visible_date !== '未标注';
    sourceRows.push({
      source_uid: uid,
      term,
      card_group: card.card_group,
      source_id: s.source_id ?? '',
      url: s.url ?? '',
      publisher: s.publisher ?? '',
      title: s.title ?? '',
      visible_date: s.visible_date ?? '未标注',
      retrieved_at: s.retrieved_at ?? RETRIEVED_AT,
      first_party: Boolean(s.first_party),
      shows_actual_usage: Boolean(s.shows_actual_usage),
      evidence_kind: s.evidence_kind ?? '',
      quoted_context: s.quoted_context ?? '',
      dedup_key: s.dedup_key ?? '',
      recent_than_cutoff: Boolean(dated && String(s.visible_date) >= RECENT_CUTOFF),
      corpus_use_allowed: Boolean(s.shows_actual_usage),
      license_or_permission: '仅引用为用法证据；未取得任何音频或真实用户口令授权',
      allowed_use: '词源与用法取证；不用于复制原句进入训练集',
    });
  }
}

// ---------------------------------------------------------------- 词卡
const rows = [];
for (const [term, card] of [...byTerm].sort((a, b) => a[0].localeCompare(b[0], 'zh'))) {
  const dims = (card.adjustable_dimensions ?? []).filter((d) => ALLOWED_DIMS.has(d));
  const rejected = (card.adjustable_dimensions ?? []).filter((d) => !ALLOWED_DIMS.has(d));
  const pubs = new Set((card.sources ?? []).map((s) => s.publisher).filter(Boolean));
  const dated = (card.sources ?? []).filter((s) => s.visible_date && s.visible_date !== '未标注');
  const recent = dated.filter((s) => String(s.visible_date) >= RECENT_CUTOFF);
  const usage = (card.sources ?? []).filter((s) => s.shows_actual_usage);
  const decision = CARDS[term];
  const isAsr = Boolean(card.asr_verdict);
  const status = isAsr
    ? `asr_${card.asr_verdict}`
    : (card.sources ?? []).length === 0
      ? 'excluded_no_source'
      : recent.length >= 2 && pubs.size >= 2
        ? 'recent_multi_source'
        : (card.sources ?? []).length >= 2 && usage.length >= 1
          ? 'multi_source_at_least_one_usage'
          : 'single_or_weak_source_pending';

  rows.push({
    v: 1,
    term,
    card_group: card.card_group,
    status,
    is_listening_term: card.is_listening_term !== false && Boolean(decision),
    senses: card.senses ?? [],
    source_count_independent: pubs.size,
    source_count_records: (card.sources ?? []).length,
    first_party_count: (card.sources ?? []).filter((s) => s.first_party).length,
    dated_count: dated.length,
    recent_count: recent.length,
    recent_window: card.recent_window ?? '',
    recent_multi_source: Boolean(recent.length >= 2 && pubs.size >= 2),
    sources_with_usage: usage.length,
    source_ids: (card.sources ?? []).map((s) => s.source_id).filter(Boolean),
    source_publishers: [...pubs],
    synonyms: card.synonyms ?? [],
    confusables: card.confusables ?? [],
    cooccurring_terms: card.cooccurring_terms ?? [],
    adjustable_dimensions: dims,
    adjustable_dimensions_rejected: rejected,
    non_dsp_attributes: card.non_dsp_attributes ?? [],
    asr_candidate_of: card.asr_candidate_of ?? null,
    asr_verdict: card.asr_verdict ?? null,
    asr_evidence: card.asr_evidence ?? null,
    contract_decision: decision ? {
      ops: decision.desire,
      complaint_ops: decision.complaint,
      preserve_ops: decision.preservePlan,
      must_preserve: decision.preserveList,
      unsupported_say: decision.beyond,
      clarify_question: decision.aloneQuestion,
      note: decision.note,
    } : null,
    playbook: decision ? {
      单点名需要消歧: { text: `${term}。`, expect: 'clarify', question: decision.aloneQuestion },
      用户解释自己想要什么: { text: `想要${term}那种感觉`, expect: 'ok', ops: decision.desire },
      同词另一解释: { text: decision.otherTexts[0], expect: 'ok', ops: decision.other },
      嫌当前太像该风格: { text: `现在太${term}了，往回收一收`, expect: 'ok', ops: decision.complaint },
      禁改项: { text: decision.preserveTexts[0], expect: 'ok', ops: decision.preservePlan, must_preserve: decision.preserveList },
      超能力要求: { text: decision.beyondTexts[0], expect: 'unsupported', say: decision.beyond },
    } : null,
    unusable_reason: isAsr
      ? `疑似 ASR 误识，候选「${card.asr_candidate_of}」；原串只作歧义题，不据此出调音标签`
      : (card.sources ?? []).length === 0
        ? '零独立来源，两次精确串检索均零命中；不接受为合格词卡'
        : null,
    unreachable: card.unreachable ?? [],
    notes: card.notes ?? '',
    retrieved_at: RETRIEVED_AT,
    _files: card._files,
  });
}

// ---------------------------------------------------------------- 门禁
const problems = [];
for (const row of rows) {
  if (row.adjustable_dimensions_rejected.length > 0) {
    problems.push(`${row.term}: 出现不在 13+9 白名单里的维度 ${row.adjustable_dimensions_rejected.join(',')}`);
  }
  if (row.status === 'excluded_no_source') {
    problems.push(`${row.term}: 零独立来源，不进训练集（保留在索引里说明原因）`);
  }
  for (const [klass, item] of Object.entries(row.playbook ?? {})) {
    if (!item.text) problems.push(`${row.term}/${klass}: 缺例句`);
  }
}
const usable = rows.filter((r) => r.is_listening_term && !r.unusable_reason);
const withSources = rows.filter((r) => r.source_count_records > 0);
if (withSources.length < 24) {
  problems.push(`有来源的词卡只有 ${withSources.length} 张，任务书要求 ≥24`);
}
if (usable.length < 24) {
  // 任务书允许"词卡**或**有证据的缺口清单"；这里把差额写清，不靠凑数补到 24。
  problems.push(`可直接用于 C 包训练的合格词卡 ${usable.length} 张（<24）：其余是带证据的缺口条目，见 voice-styles.jsonl 的 unusable_reason`);
}

mkdirSync(DEST, { recursive: true });
const writeJsonl = (file, list) => {
  writeFileSync(path.join(DEST, file), list.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
};
writeJsonl('sources.jsonl', sourceRows);
writeJsonl('voice-styles.jsonl', rows);

const summary = {
  terms: rows.length,
  cards_with_sources: withSources.length,
  usable_for_training: usable.length,
  gap_entries: rows.length - usable.length,
  sources: sourceRows.length,
  first_party: sourceRows.filter((s) => s.first_party).length,
  with_usage: sourceRows.filter((s) => s.shows_actual_usage).length,
  recent_multi_source: rows.filter((r) => r.recent_multi_source).map((r) => r.term),
  excluded: rows.filter((r) => r.status === 'excluded_no_source').map((r) => r.term),
  pending: rows.filter((r) => r.status === 'single_or_weak_source_pending').map((r) => r.term),
  asr: rows.filter((r) => r.asr_verdict).map((r) => `${r.term}→${r.asr_candidate_of}(${r.asr_verdict})`),
  problems,
  files: {
    sources: path.relative(REPO, path.join(DEST, 'sources.jsonl')).split(path.sep).join('/'),
    cards: path.relative(REPO, path.join(DEST, 'voice-styles.jsonl')).split(path.sep).join('/'),
  },
};
writeFileSync(path.join(DEST, 'summary.json'), JSON.stringify(summary, null, 1) + '\n', 'utf8');
console.log(JSON.stringify(summary, null, 1));
