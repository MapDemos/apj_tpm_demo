/**
 * LLM Client — the only module allowed to call Claude API.
 * Handles L1 (query parsing) and L2 (candidate negative filter).
 * Reference: systemdesign_20260704.md §2-1, implementation_instructions §5, §6
 */

class LLMClient {
  constructor(config) {
    this.config = config;
    this.resetStats();
  }

  /** Reset per-run stats (tokens, time, calls) keyed by role. */
  resetStats() {
    // cacheRead/cacheWrite: プロンプトキャッシュのヒット可視化用（read=約0.1倍/write=約1.25倍）。
    this.stats = {
      L0:   { model: this.config.L0_MODEL,   inTok: 0, outTok: 0, cacheRead: 0, cacheWrite: 0, ms: 0, calls: 0 },
      L1c:  { model: this.config.L1_CONFIRM_MODEL, inTok: 0, outTok: 0, cacheRead: 0, cacheWrite: 0, ms: 0, calls: 0 },
      L1:   { model: this.config.L1_MODEL,   inTok: 0, outTok: 0, cacheRead: 0, cacheWrite: 0, ms: 0, calls: 0 },
      L1_3: { model: this.config.L1_3_MODEL, inTok: 0, outTok: 0, cacheRead: 0, cacheWrite: 0, ms: 0, calls: 0 },
      L2_1: { model: this.config.L2_1_MODEL, inTok: 0, outTok: 0, cacheRead: 0, cacheWrite: 0, ms: 0, calls: 0 },
      L2_2: { model: this.config.L2_2_MODEL, inTok: 0, outTok: 0, cacheRead: 0, cacheWrite: 0, ms: 0, calls: 0 },
      L3:   { model: this.config.L3_MODEL,   inTok: 0, outTok: 0, cacheRead: 0, cacheWrite: 0, ms: 0, calls: 0 },
    };
  }

  /**
   * L3: suggest differentiating landmarks for narrowing. Given the remaining candidates
   * and each one's nearby poi_label names, pick 2-4 recognizable landmarks that are near
   * only SOME candidates, phrased as short conditions. Returns string[] (empty on none).
   * @param {Array<{name:string, nearby:string[]}>} candList
   * @param {string} lang
   */
  async suggestLandmarks(candList, lang = 'ja') {
    if (typeof PROMPT_L3 === 'undefined') throw new Error('PROMPT_L3 not loaded');
    if (!candList || candList.length < 2) return [];
    if (this.config.useAIOnMapboxData === false) return []; // AI OFF → 絞り込み目印の提案なし
    const langNote = lang === 'en' ? ' Write the suggestions in English (keep Japanese place names as-is).' : '';
    try {
      const result = await this._callClaude(
        {
          system: PROMPT_L3,
          user:   `候補と近傍ランドマーク:\n${JSON.stringify(candList)}\n\n候補を区別できる目印を2〜4個。${langNote}JSONのみ返してください。`,
        },
        512,
        this.config.L3_MODEL,
        'L3'
      );
      const json = this._extractJSON(result);
      const arr = json && Array.isArray(json.suggestions) ? json.suggestions : [];
      return arr.filter(s => typeof s === 'string' && s.trim()).slice(0, 4);
    } catch {
      return [];
    }
  }

  /**
   * L3 (overflow clarify): from a list of nearby landmark names, pick the most
   * RECOGNIZABLE / well-known ones (3-4) to prompt the user. Returns names (string[]).
   * @param {string[]} names
   * @param {string} lang
   */
  async suggestProminentLandmarks(names, lang = 'ja') {
    if (!names || !names.length) return [];
    // AI OFF → 機械的に先頭4件を選ぶ（知名度判定はできないが、提案自体は機能させる。2026-10-20合意）。
    if (this.config.useAIOnMapboxData === false) return names.slice(0, 4);
    const sys = 'あなたは位置特定を助けるアシスタントです。与えられたランドマーク名の一覧から、一般に知名度が高く人が思い出しやすいもの（公園・公共施設・有名チェーン・駅・大型商業施設・ランドマーク建物など）を3〜4個選んで返してください。無名・番地のみ・一般的すぎるものは避ける。一覧に実在する名前をそのまま返す。出力はJSONのみ: {"suggestions": ["名前", ...]}。';
    try {
      const result = await this._callClaude(
        { system: sys, user: `ランドマーク名一覧:\n${JSON.stringify(names)}\n\n知名度の高いものを3〜4個。JSONのみ返してください。` },
        400,
        this.config.L3_MODEL,
        'L3'
      );
      const json = this._extractJSON(result);
      const arr = json && Array.isArray(json.suggestions) ? json.suggestions : [];
      return arr.filter(s => typeof s === 'string' && s.trim()).slice(0, 4);
    } catch {
      return [];
    }
  }

  /**
   * L1-3 (broad-proximity narrowing): given a too-broad proximity area name
   * (e.g. 「鎌倉市」), propose real, well-known, geographically SPREAD sub-anchors
   * (major stations / districts / landmarks) a user would recognize, so JS can offer
   * them as narrowing buttons. World-knowledge enumeration only — JS grounds each via
   * Search Box (drops any that don't resolve / fall outside the area), so a stray name
   * is harmless. Returns names (string[]). This is the FRONT half (before 1次検索);
   * distinct from L3 which narrows AFTER candidates are found.
   * @param {string} areaText - the broad area (e.g. 「鎌倉市」)
   * @param {string} lang
   */
  async suggestProximityAnchors(areaText, lang = 'ja') {
    if (!areaText) return [];
    const en = lang === 'en';
    const sys = en
      ? 'You help pinpoint locations. Given a broad area that is too large to be a useful "nearby" reference, list 6-8 REAL, well-known, and geographically SPREAD sub-places within it (major train stations, well-known districts/neighborhoods, or landmark facilities) that a user would recognize and could use to narrow down. Prefer train stations. Avoid the area name itself, vague/duplicate/too-generic names. Output JSON only: {"suggestions": ["name", ...]}.'
      : 'あなたは位置特定を助けるアシスタントです。「近く」の基準にするには広すぎるエリアが与えられます。その中にある、実在し・知名度が高く・地理的に散らばった下位の場所を6〜8個挙げてください（主要な鉄道駅、有名な地区・町名、目印になる施設）。駅を優先。エリア名そのもの・曖昧/重複/一般的すぎる名前は避ける。出力はJSONのみ: {"suggestions": ["名前", ...]}。';
    try {
      const result = await this._callClaude(
        { system: sys, user: en
          ? `Broad area: 「${areaText}」\n\nList 6-8 recognizable, spread-out sub-places. JSON only.`
          : `広すぎるエリア: 「${areaText}」\n\n知名度が高く散らばった下位の場所を6〜8個。JSONのみ返してください。` },
        400,
        this.config.L1_3_MODEL,
        'L1_3'
      );
      const json = this._extractJSON(result);
      const arr = json && Array.isArray(json.suggestions) ? json.suggestions : [];
      return arr.filter(s => typeof s === 'string' && s.trim()).slice(0, 8);
    } catch {
      return [];
    }
  }

  /**
   * L1-3 (colloquial place interpretation / 「もしかして」): a place name may be
   * colloquial/partial/ambiguous (「青山」) while the user commonly means a specific
   * well-known place (東京都港区南青山). Search Box forward-search alone can't surface it
   * (南青山 isn't even in the "青山" results), so world knowledge is required. Return the
   * canonical full name(s) (1-3); JS grounds each via Search Box. Return [] when the name
   * is already specific enough (a city/ward/clear area) — those go to the broad-proximity
   * gate instead of 「もしかして」. Runs in PARALLEL with Search Box (no added latency).
   * @param {string} text - the place name as the user said it (「青山」)
   * @param {string} lang
   */
  async interpretPlaceName(text, lang = 'ja', regionHint = null) {
    if (!text) return [];
    const en = lang === 'en';
    const sys = en
      ? 'You interpret Japanese place names. If the given name is colloquial/partial/ambiguous but a well-known specific place is commonly meant, return its canonical full name(s) (1-3), e.g. "青山" → "東京都港区南青山", "東京都港区北青山". If it is already specific enough (a city/ward/clearly-defined area), return an empty list. Use real official names. Output JSON only: {"places": ["...", ...]}.'
      : 'あなたは日本の地名解釈アシスタントです。与えられた地名が口語的・部分的・曖昧で、一般常識的に特定の有名な場所を指すと考えられる場合、その正式な地名を1〜3個返してください（例:「青山」→「東京都港区南青山」「東京都港区北青山」）。市区町村や明確に定まった地名など、既に十分具体的な場合は空配列。実在する正式名称で。出力はJSONのみ: {"places": ["...", ...]}。';
    // regionHint（県/市区が明示されている）: 解釈をその中に限定させる（岩手県の青山→盛岡市青山）。
    const regionNote = regionHint
      ? (en ? ` The place is within ${regionHint} — interpret it there (e.g. within that prefecture/city), not elsewhere.`
            : ` この地名は「${regionHint}」の中にあります。その中（都道府県/市区内）で解釈してください（他地域の同名を出さない）。`)
      : '';
    try {
      const result = await this._callClaude(
        { system: sys + regionNote, user: en ? `Place name: 「${text}」${regionHint ? ` (in ${regionHint})` : ''}\nJSON only.` : `地名: 「${text}」${regionHint ? `（${regionHint}内）` : ''}\nJSONのみ返してください。` },
        300,
        this.config.L1_3_MODEL,
        'L1_3'
      );
      const json = this._extractJSON(result);
      const arr = json && Array.isArray(json.places) ? json.places : [];
      return arr.filter(s => typeof s === 'string' && s.trim()).slice(0, 3);
    } catch {
      return [];
    }
  }

  // ─────────────────────────────────────────────
  // L1: Natural language → QuerySchema
  // ─────────────────────────────────────────────

  /**
   * Parse user text into QuerySchema JSON.
   * If previousText provided, re-parse (previousText + newText) from scratch (K).
   * @param {string} userText
   * @param {string|null} previousText - full previous query text for re-parse
   * @returns {Promise<object>} raw QuerySchema (before validation/filling)
   */
  async parseQuery(userText, previousText = null, lang = 'ja', retryHint = '', skipConfirmation = false) {
    const fullText = previousText ? `${previousText}\n追加情報：${userText}` : userText;
    // 上限超過分も含め全条件＋各poiのqueries[]を出すため出力が長くなり得る。max_tokens不足だと
    // JSONが途中で切れてパース失敗→「通信エラー」になる。余裕を持たせる（§透明化A・config化）。
    const MAX_TOK = this.config.L1_MAX_TOKENS || 3000;

    let lastDetail = '';
    for (let attempt = 0; attempt <= this.config.L1_MAX_RETRY; attempt++) {
      try {
        const { text, stop_reason } = await this._callClaude(
          this._buildL1Prompt(fullText, lang, retryHint, skipConfirmation),
          MAX_TOK,
          this.config.L1_MODEL,
          'L1',
          // L1は出力が大きく生成に時間がかかる → 既定8秒では足りない。専用に長めのタイムアウト。
          // cacheSystem: 巨大で不変な L1 システムプロンプトをプロンプトキャッシュ（2回目以降は約90%減）。
          { returnMeta: true, cacheSystem: true, timeoutMs: Math.max(this.config.API_TIMEOUT_MS, this.config.L1_TIMEOUT_MS || 20000) }
        );
        const json = this._extractJSON(text);
        if (json) return json;
        // JSONが取れない＝打ち切り or 不正JSON。原因を詳細化（デバッグ表示・リトライ判断用）。
        const truncated = stop_reason === 'max_tokens';
        const tail = (text || '').slice(-160).replace(/\s+/g, ' ');
        lastDetail = truncated
          ? `L1 response truncated (stop_reason=max_tokens, max_tokens=${MAX_TOK}). 条件を減らすか max_tokens を上げてください。tail="…${tail}"`
          : `L1 returned unparseable JSON (stop_reason=${stop_reason}). tail="…${tail}"`;
        // 打ち切りは再試行しても同じ長さで切れる（temp=0・決定的）→ リトライせず即中断。
        if (truncated) break;
      } catch (e) {
        // ネットワーク/HTTP等の一過性エラーはリトライ価値がある→ ループ継続（最終試行後にthrow）。
        lastDetail = e?.message || String(e);
      }
    }
    throw new Error(lastDetail || 'L1: failed to produce valid JSON after retries');
  }

  /**
   * L0: 会話マネジメント＋意図分類。confirmInput(L1-1)の後継。必ず何か返す（非query/雑談でも沈黙しない）。
   * 振り分け（intent）＝非決定でよい。地理的な意味の確定はしない（それはエンジンの仕事）。
   * @returns {Promise<{intent: 'new_search'|'refine'|'chatter'|'off_mission', reply: string}>}
   */
  async converse(userText, lang = 'ja', history = []) {
    const fallback = { intent: 'new_search', reply: '' };
    if (typeof PROMPT_L0 === 'undefined') return fallback;
    try {
      const langNote = lang === 'en' ? '\nReply in English.' : '';
      const messages = [
        ...history.map(h => ({ role: h.role === 'user' ? 'user' : 'assistant', content: h.text })),
        { role: 'user', content: `発話:\n${userText}${langNote}` },
      ];
      const result = await this._callClaude(
        { system: PROMPT_L0, messages },
        220,
        this.config.L0_MODEL || 'gpt-5-mini',
        'L0',
        { cacheSystem: true } // 不変な L0 システムプロンプトをプロンプトキャッシュ（同一セッション内で複数回呼ばれる）
      );
      const json = this._extractJSON(result);
      if (json && typeof json.reply === 'string') {
        return {
          intent: ['new_search', 'refine', 'chatter', 'off_mission'].includes(json.intent) ? json.intent : 'new_search',
          reply: json.reply.trim().replace(/^["「]|["」]$/g, ''),
        };
      }
      // JSON化を忘れて生の自然文のまま返すことがある（describeResultsと同じフォールバック）。
      // { を含まなければ、その生テキストをそのままreplyとして使う（intentはnew_searchに固定）。
      if (!json && result && !result.includes('{')) {
        return { intent: 'new_search', reply: result.trim().replace(/^["「]|["」]$/g, '') };
      }
      return fallback;
    } catch { return fallback; }
  }

  /**
   * L1-2が確定したschemaの事実(summaryText)をL0の声で自然文に言い換える（振り分けは行わない、
   * schema成功時のみ呼ばれる）。エンジンへの逆流は無い一方通行（この結果はUI表示・会話履歴にのみ使う）。
   * @returns {Promise<string>}
   */
  async confirmSchema(summaryText, lang = 'ja', history = []) {
    if (typeof PROMPT_L0 === 'undefined' || !summaryText) return '';
    try {
      const langNote = lang === 'en' ? '\nReply in English.' : '';
      const messages = [
        ...history.map(h => ({ role: h.role === 'user' ? 'user' : 'assistant', content: h.text })),
        { role: 'user', content: `[確定した検索内容]\n${summaryText}${langNote}` },
      ];
      const result = await this._callClaude(
        { system: PROMPT_L0, messages },
        220,
        this.config.L0_MODEL || 'gpt-5-mini',
        'L0',
        { cacheSystem: true } // 不変な L0 システムプロンプトをプロンプトキャッシュ（同一セッション内で複数回呼ばれる）
      );
      const json = this._extractJSON(result);
      if (json && typeof json.reply === 'string') {
        return json.reply.trim().replace(/^["「]|["」]$/g, '');
      }
      // JSON化を忘れて生の自然文のまま返すことがある（describeResultsと同じフォールバック）。
      if (!json && result && !result.includes('{')) {
        return result.trim().replace(/^["「]|["」]$/g, '');
      }
      return '';
    } catch { return ''; }
  }

  /**
   * 確度ラベル＋上位候補（名前・スコア・満たしている条件）＋総件数(summaryText、JS決定的に作成)
   * をL0の声で自然文にまとめる。将来「処理ビューOFF＝会話モード」で候補パネルが無い時にも、
   * この発話だけで結果の内容が伝わることを見据えた実装。エンジンへの逆流は無い一方通行。
   * @returns {Promise<string>}
   */
  async describeResults(summaryText, lang = 'ja', history = []) {
    if (typeof PROMPT_L0 === 'undefined' || !summaryText) return '';
    // AI OFF → 呼び出し元(query-engine.js _showResults)は空文字を「失敗」と同様に扱い、
    // 確度ラベルごとの固定文言(M[confidenceKey])にフォールバックする。
    if (this.config.useAIOnMapboxData === false) return '';
    try {
      const langNote = lang === 'en' ? '\nReply in English.' : '';
      const messages = [
        ...history.map(h => ({ role: h.role === 'user' ? 'user' : 'assistant', content: h.text })),
        { role: 'user', content: `[検索結果]\n${summaryText}${langNote}` },
      ];
      // 上位5件の比較・言及を含むため、他のL0呼び出し(220)より長めのmax_tokensが要る
      // （220だとJSON前に自然文で下書きしてしまい、そのままJSON側で尻切れ→パース失敗する事例が発生）。
      const result = await this._callClaude(
        { system: PROMPT_L0, messages },
        500,
        this.config.L0_MODEL || 'gpt-5-mini',
        'L0',
        { cacheSystem: true } // 不変な L0 システムプロンプトをプロンプトキャッシュ（同一セッション内で複数回呼ばれる）
      );
      const json = this._extractJSON(result);
      if (json && typeof json.reply === 'string') {
        return json.reply.trim().replace(/^["「]|["」]$/g, '');
      }
      // JSON化を忘れて生の自然文のまま返してくることがある（Haikuで時々発生・中身自体は正しい
      // ことが多い）。JSONを書こうとした形跡（{ を含む）が無ければ、その生テキストをそのまま
      // 使う（壊れたJSONっぽい時は安全側で固定文言フォールバックのまま）。
      if (!json && result && !result.includes('{')) {
        return result.trim().replace(/^["「]|["」]$/g, '');
      }
      return '';
    } catch { return ''; }
  }

  /**
   * フィードバックパネル（終了する/更に絞り込む/探し直す）でボタン番号に一致しない自由文が
   * 来た時、その自由文がどの操作を意味するかをL0に振り分けさせる（意味の確定ではなく
   * ルーティング＝非決定でよい。実際の絞り込み・検索処理は既存の決定的なエンジンロジックが担う）。
   * canNarrow=falseの時は"narrow"という選択肢自体が存在しないため、返っても呼び出し側で
   * 'research'に補正すること。呼び出し失敗時は呼び出し側で'research'にフォールバックする想定。
   * @returns {Promise<'done'|'narrow'|'research'|''>} 空文字は分類失敗（呼び出し側でフォールバック）
   */
  async classifyFeedback(freeText, context = {}, lang = 'ja', history = []) {
    if (typeof PROMPT_L0 === 'undefined' || !freeText) return '';
    try {
      const langNote = lang === 'en' ? '\nReply in English.' : '';
      const ctxLines = [
        `絞り込み可能: ${context.canNarrow ? 'はい' : 'いいえ'}`,
        context.proximityLabel ? `検索基準: ${context.proximityLabel}` : null,
        `発話: 「${freeText}」`,
      ].filter(Boolean).join('\n');
      const messages = [
        ...history.map(h => ({ role: h.role === 'user' ? 'user' : 'assistant', content: h.text })),
        { role: 'user', content: `[絞り込みの回答]\n${ctxLines}${langNote}` },
      ];
      const result = await this._callClaude(
        { system: PROMPT_L0, messages },
        150,
        this.config.L0_MODEL || 'gpt-5-mini',
        'L0',
        { cacheSystem: true } // 不変な L0 システムプロンプトをプロンプトキャッシュ（同一セッション内で複数回呼ばれる）
      );
      const json = this._extractJSON(result);
      if (!json || !['done', 'narrow', 'research'].includes(json.action)) return '';
      return json.action;
    } catch { return ''; }
  }

  /**
   * 高速な確認文だけを生成（L1本体と並行してHaikuで実行し、真っ先に「〜を探しますね」を出す）。
   * 解析はしない＝ユーザーの依頼の丁寧な復唱のみ。場所探し以外なら空文字。L0導入後は非活性。
   * @returns {Promise<string>}
   */
  async confirmInput(userText, lang = 'ja') {
    if (typeof PROMPT_CONFIRM === 'undefined') return '';
    try {
      const langNote = lang === 'en' ? '\nReply in English.' : '';
      const result = await this._callClaude(
        { system: PROMPT_CONFIRM, user: `発話:\n${userText}${langNote}` },
        160,
        this.config.L1_CONFIRM_MODEL || 'gpt-5-mini',
        'L1c' // stats未計上（L1本体を汚さない・極小コール）
      );
      const text = (result || '').trim().replace(/^["「]|["」]$/g, '');
      return text.length > 1 ? text : '';
    } catch { return ''; }
  }

  /**
   * Parse a refinement hint as a DELTA against the current understanding (never a
   * full rebuild-from-text, so existing conditions are never lost). Returns the
   * conditions to add/remove and any target/proximity change, plus a confirmation.
   * @param {object} schema - current QuerySchema
   * @param {string} hintText - user's refinement text
   * @returns {Promise<{add_conditions:Array, remove_condition_texts:string[], new_target:object|null, new_proximity:object|null, confirmation:string}|null>}
   */
  async parseRefinement(schema, hintText, lang = 'ja') {
    if (typeof PROMPT_L1_REFINE === 'undefined') throw new Error('PROMPT_L1_REFINE not loaded');
    const summary = {
      target:     schema?.target?.text ?? null,
      proximity:  (schema?.proximity?.anchors || []).map(a => a.text),
      conditions: (schema?.conditions || []).map(c => c.text ?? c.type),
    };
    const langNote = lang === 'en' ? ' confirmation は英語で（条件のtext等は日本語のまま）。' : '';
    try {
      const result = await this._callClaude(
        {
          system: PROMPT_L1_REFINE,
          user:   `現在の理解:\n${JSON.stringify(summary)}\n\n追加情報:「${hintText}」\n\n${langNote}差分JSONのみを返してください。`,
        },
        900,
        this.config.L1_MODEL,
        'L1'
      );
      const json = this._extractJSON(result);
      if (!json) return null;
      return {
        add_conditions:        Array.isArray(json.add_conditions) ? json.add_conditions : [],
        remove_condition_texts: Array.isArray(json.remove_condition_texts) ? json.remove_condition_texts.map(String) : [],
        new_target:            (json.new_target && typeof json.new_target === 'object') ? json.new_target : null,
        new_proximity:         (json.new_proximity && Array.isArray(json.new_proximity.anchors) && json.new_proximity.anchors.length) ? json.new_proximity : null,
        confirmation:          typeof json.confirmation === 'string' ? json.confirmation : '',
      };
    } catch {
      return null;
    }
  }

  // ─────────────────────────────────────────────
  // L2-1: category validity check (通常クエリ) — see poi_category/class, not names
  // ─────────────────────────────────────────────

  /**
   * For each group, decide which poi_category / class values are CLEARLY NOT the
   * intent (to remove). Conservative: only clearly-wrong categories are removed;
   * ambiguous/parent/missing categories are kept. Names are NOT sent — only the
   * intent text + deduped category vocabularies.
   * @param {Array<{key:string, intent:string, poi_category:string[], class:string[]}>} groups
   * @returns {Promise<Object|null>} { [key]: { remove_poi_category:Set, remove_class:Set } } or null on failure
   */
  async filterCategories(groups) {
    if (!groups || groups.length === 0) return {};
    if (this.config.useAIOnMapboxData === false) return null; // AI OFF → 呼び出し元は「parse失敗」と同じ扱いで全部残す

    const result = await this._callClaude(
      this._buildL2_1Prompt(groups),
      512,
      this.config.L2_1_MODEL,
      'L2_1',
      { cacheSystem: true } // 不変な L2-1 システムプロンプトをプロンプトキャッシュ
    );
    try {
      const json = this._extractJSON(result);
      if (!json) return null;
      const out = {};
      for (const g of groups) {
        const r = json[g.key] || {};
        out[g.key] = {
          remove_poi_category: new Set((r.remove_poi_category || []).map(String)),
          remove_class:        new Set((r.remove_class        || []).map(String)),
        };
      }
      return out;
    } catch {
      return null; // parse failure → caller keeps all (no filtering)
    }
  }

  // ─────────────────────────────────────────────
  // L2-2 DEDUP: name-based duplicate consolidation for coordinate-clustered candidates
  // (座標が至近距離のクラスタだけをJS側で作り、ここでは名前の意味判定のみ行う)
  // L2-2(名前関連性)完了後の絞られた母集団に対して呼ばれる想定（呼び出し元コメント参照）。
  // ─────────────────────────────────────────────

  /**
   * For each cluster of candidates that are already known to be within a few meters of
   * each other (JS-side geometric filter — this function does NOT see coordinates),
   * decide which ones are the same real-world place by name. Conservative: on any
   * failure, returns null and the caller must keep all candidates as distinct
   * (same fail-safe convention as filterCategories/rateCandidates).
   * @param {Array<{key:string, names:string[]}>} clusters
   * @returns {Promise<Object|null>} { [key]: number[][] } merge groups (indices into names), or null on failure
   */
  async dedupCandidateClusters(clusters) {
    if (!clusters || clusters.length === 0) return {};
    if (this.config.useAIOnMapboxData === false) return null; // AI OFF → 呼び出し元は全候補を別々のまま残す
    if (typeof PROMPT_L2_DEDUP === 'undefined') return null;
    try {
      const payload = clusters.map(c => ({ key: c.key, names: c.names }));
      const result = await this._callClaude(
        {
          system: PROMPT_L2_DEDUP,
          user: `グループ:\n${JSON.stringify(payload, null, 0)}\n\n各グループについて、同一の実在場所を指すとみなせる名前の組だけを merge に入れて {"<key>":{"merge":[[i,j],...]}, ...} 形式で返してください。迷ったら統合しない。JSONのみ。`,
        },
        400,
        this.config.L2_2_MODEL, // 「同一店舗か」の名前ニュアンス判定はL2-2(名前関連性)と同種のタスク→同モデルを流用
        'L2_2',
        { cacheSystem: true }
      );
      const json = this._extractJSON(result);
      if (!json) return null;
      const out = {};
      for (const c of clusters) {
        const r = json[c.key];
        out[c.key] = Array.isArray(r?.merge) ? r.merge : [];
      }
      return out;
    } catch {
      return null; // parse/call failure → caller keeps all candidates distinct
    }
  }

  // ─────────────────────────────────────────────
  // direct-geocode短絡判定: 完全一致(name-match.js)で決まらなかった時の軽いAI判定(2段目)
  // ─────────────────────────────────────────────

  /**
   * query-engine.js の _tryDirectGeocode から呼ばれる。direct-geocodeで見つかった候補
   * （最大5件）の中に、ユーザー発話と「確実に同一」と言える1件があるかだけを判定する
   * （L2-2の4段階評価と違い、ここは確実な1件に絞れるかどうかだけの単純な二択。曖昧なら
   * null＝呼び出し元はL1〜L3のfuzzy探索パイプラインにフォールバックする）。
   * @param {string} text - ユーザー発話全文
   * @param {Array<{name:string, full_address:string}>} candidates - Search Box結果（最大5件）
   * @returns {Promise<object|null>} 確信を持てた候補オブジェクト、無ければnull
   */
  async judgeDirectGeocode(text, candidates) {
    if (!candidates || candidates.length === 0) return null;
    if (this.config.useAIOnMapboxData === false) return null; // AI OFF → 一致なし扱い（従来のfuzzyパイプラインへ）
    const sys = 'あなたは地名解釈のアシスタントです。ユーザーの発話全体が「1つの具体的な場所・施設の名前' +
      '（＋探して等の軽い付加語）だけ」を言っているとみなせる場合に限り、候補一覧の中から確実に同一と' +
      '判断できるものが1つだけあれば、そのidを返してください。' +
      '【重要】ユーザーの発話に、距離・時間（徒歩n分、n分以内等）・位置関係（〜沿い、〜の近く等）・' +
      '施設の種類や条件の説明など、場所の名前以外の要素が含まれている場合は、たとえ候補の名前に発話中の' +
      '地名の単語（例:「徳島」）が部分的に含まれていても、絶対にmatchさせないこと' +
      '（それは探したい条件であって、答えそのものではない）。地名の単語が一致するだけでは不十分。' +
      '表記ゆれ（ハイフン・スペース・法人格の有無等）の違いは同一とみなしてよいが、' +
      '別の支店・別の店舗・別の住所である可能性が少しでもあれば「確実」と判断しないこと。' +
      '自信が持てない場合は必ずnullを返す。出力はJSONのみ: {"match_id": "0"のような文字列 または null}。';
    const list = candidates.map((c, i) => `{"id":"${i}","name":${JSON.stringify(c.name || '')},"full_address":${JSON.stringify(c.full_address || '')}}`).join('\n');
    const result = await this._callClaude(
      { system: sys, user: `ユーザー発話：「${text}」\n\n候補:\n${list}\n\nJSONのみ返してください。` },
      200,
      this.config.L2_1_MODEL, // 新規ロールは作らず既存の軽量フィルタ用モデルを流用（統計は追跡しない）
      null,
    );
    try {
      const json = this._extractJSON(result);
      const idx = json?.match_id != null ? Number(json.match_id) : NaN;
      if (!Number.isInteger(idx) || idx < 0 || idx >= candidates.length) return null;
      return candidates[idx];
    } catch {
      return null;
    }
  }

  // ─────────────────────────────────────────────
  // L2-2: target relevance check on candidates (name-based, 4-level)
  // ─────────────────────────────────────────────

  /**
   * Rate candidates against the intent (4-level). Returns
   * { definitely:Set, probably:Set, no:Set } of ids. Unlisted ids = 'unknown'
   * (kept, low). null on parse failure (caller keeps all as 'unknown').
   * @param {string} intentLabel - human-readable description of what is being searched
   * @param {Array<{id: number|string, name: string}>} candidates
   */
  async rateCandidates(intentLabel, candidates) {
    if (!candidates || candidates.length === 0) return { definitely: new Set(), probably: new Set(), no: new Set() };
    if (this.config.useAIOnMapboxData === false) return null; // AI OFF → 呼び出し元は全候補をunknown扱いのまま残す

    const result = await this._callClaude(
      this._buildL2_2Prompt(intentLabel, candidates),
      1024,
      this.config.L2_2_MODEL,
      'L2_2',
      { cacheSystem: true } // 不変な L2-2 システムプロンプトをプロンプトキャッシュ
    );
    try {
      const json = this._extractJSON(result);
      if (!json) return null;
      return {
        definitely: new Set((json.definitely || []).map(String)),
        probably:   new Set((json.probably   || []).map(String)),
        no:         new Set((json.no         || []).map(String)),
      };
    } catch {
      return null; // parse failure → caller keeps all as 'unknown'
    }
  }

  // ─────────────────────────────────────────────
  // Internal
  // ─────────────────────────────────────────────

  /**
   * モデル別のタイムアウト下限(ms)。gpt-5-mini は reasoningモデルで Haiku より1コールが
   * 重いため、既定8秒だと L2/L3 でもタイムアウトしがち → 常に下限を引き上げる
   * （L1 は元々 L1_TIMEOUT_MS=20s で十分長い）。全ロール単一モデル運用のためモデル名分岐は不要。
   */
  _minTimeoutMs(model) {
    return this.config.SLOW_MODEL_TIMEOUT_MS || 20000;
  }

  /**
   * OpenAI Chat Completions API を叩く。関数名は geonator 本家との互換のため _callClaude のまま
   * 残しているが、中身は Anthropic ではなく OpenAI 向け（geonator_gpt_live 固有）。
   * - system は messages 配列の先頭に role:'system' として畳み込む（Anthropicのsystemフィールドは無い）
   * - max_tokens → max_completion_tokens
   * - temperature は送らない（gpt-5-mini は既定値(1)固定でカスタム温度を受け付けない）
   * - response_format: json_object を常に付与（全呼び出しがJSONのみを期待する設計のため）
   * - reasoning_effort は config.OPENAI_REASONING_EFFORT（既定 minimal）
   * - プロンプトキャッシュ(cache_control相当)は実装しない。OpenAIは1024トークン以上の
   *   先頭一致プレフィックスを自動キャッシュするため、opts.cacheSystem は無視してよい。
   */
  async _callClaude(prompt, maxTokens = 400, model = null, role = null, opts = {}) {
    const controller = new AbortController();
    const useModel = model || this.config.L1_MODEL;
    // opts.timeoutMs: 呼び出し側でタイムアウトを上書き可能（L1は出力が大きく生成に時間がかかるため長め）。
    const timeoutMs = Math.max(opts.timeoutMs || this.config.API_TIMEOUT_MS, this._minTimeoutMs(useModel));
    let timedOut = false;
    const timeout = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
    const t0 = (typeof performance !== 'undefined' ? performance.now() : Date.now());

    // prompt.messages（多ターン履歴込みの配列）が渡された場合はそれを使う。
    // 従来どおり prompt.user のみの呼び出し（L1/L2/L3等）は単発メッセージのまま。
    const turns = Array.isArray(prompt.messages) ? prompt.messages : [{ role: 'user', content: prompt.user }];
    const messages = typeof prompt.system === 'string'
      ? [{ role: 'system', content: prompt.system }, ...turns]
      : turns;

    try {
      const reqBody = {
        model:               useModel,
        max_completion_tokens: maxTokens,
        messages,
        response_format:     { type: 'json_object' },
        reasoning_effort:    this.config.OPENAI_REASONING_EFFORT || 'minimal',
      };
      const url = this.config.OPENAI_API_PROXY;
      const headers = { 'Content-Type': 'application/json' };
      const resp = await fetch(url, {
        method:  'POST',
        headers,
        signal:  controller.signal,
        body: JSON.stringify(reqBody),
      });
      if (!resp.ok) throw new Error(`LLM HTTP ${resp.status}`);
      const data = await resp.json();
      // Accumulate stats by role
      const s = role && this.stats?.[role];
      if (s) {
        s.model = useModel;
        s.inTok  += data?.usage?.prompt_tokens     || 0;
        s.outTok += data?.usage?.completion_tokens || 0;
        // cacheRead: OpenAIの自動プロンプトキャッシュのヒット分（書き込み側の計測手段はない）。
        s.cacheRead += data?.usage?.prompt_tokens_details?.cached_tokens || 0;
        s.ms     += (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
        s.calls  += 1;
      }
      const text = data?.choices?.[0]?.message?.content ?? '';
      // opts.returnMeta: 呼び出し側（L1）が stop_reason を見て打ち切り(max_tokens)を検知できるようにする。
      // OpenAIのfinish_reason='length'をAnthropic互換のstop_reason='max_tokens'に正規化する。
      if (opts.returnMeta) {
        const finishReason = data?.choices?.[0]?.finish_reason ?? null;
        const stop_reason = finishReason === 'length' ? 'max_tokens' : finishReason;
        return { text, stop_reason, usage: data?.usage ?? null };
      }
      return text;
    } catch (e) {
      // abort は「時間切れ」。素の "signal is aborted without reason" では原因が分からないので明示化。
      if (timedOut || e?.name === 'AbortError') {
        throw new Error(`LLM timeout after ${timeoutMs}ms (model=${useModel}, max_tokens=${maxTokens})`);
      }
      throw e;
    } finally {
      clearTimeout(timeout);
    }
  }

  _extractJSON(text) {
    // Accept raw JSON or JSON inside ```json ... ```
    const match = text.match(/```json\s*([\s\S]*?)```/) || text.match(/(\{[\s\S]*\})/);
    if (!match) return null;
    return JSON.parse(match[1].trim());
  }

  _buildL1Prompt(userText, lang = 'ja', retryHint = '', skipConfirmation = false) {
    // Full prompt text lives in prompts/prompt-l1.js (loaded separately).
    // Here we just compose the call structure. The condition cap is injected at call
    // time (configurable) so L1 emits ≤N conditions and the confirmation stays consistent.
    if (typeof PROMPT_L1 === 'undefined') throw new Error('PROMPT_L1 not loaded');
    const maxC = Number.isFinite(this.config.MAX_CONDITIONS) ? this.config.MAX_CONDITIONS : 3;
    // confirmation is user-facing → write it in the UI language. All OTHER fields
    // (text/queries/place names) stay Japanese for the JP map data.
    const langNote = lang === 'en'
      ? ' confirmation フィールドだけは英語で書いてください（他のフィールドは日本語のまま。地名・施設名は日本語表記のままでよい）。'
      : '';
    // retryHint: 前回抽出に失敗した時の再試行で付与（壊れた音声入力を丁寧に拾い直させる注記）。
    const hint = retryHint ? `\n\n【システム注記】${retryHint}` : '';
    // 検索ボックス経由(skipL0)はconfirmationを一切表示しない（query-engine.jsのL0確認文表示は
    // !skipL0時のみ）ため、生成自体を省いてレイテンシを削る。system(キャッシュ対象)は変えず
    // user側にだけ注記を足すことで、通常フローとのプロンプトキャッシュを両立させる。
    const noConfirm = skipConfirmation ? ' confirmation フィールドは出力しないでください（今回は表示に使いません）。' : '';
    // category_tag判定用のtaxonomyはprompt-l1.js本文には書かず、呼び出し時にここで結合する
    // （データファイルはdata/category-taxonomy.js。プロンプト本文はシンプルに保つ）。
    // 結合後の全文が1つのcache_control対象になる＝taxonomyも含めてキャッシュされる。
    const taxonomyBlock = (this.config.useCategorySearch && typeof CATEGORY_TAXONOMY !== 'undefined')
      ? `\n\n## POI Category Taxonomy（category_tag出力用・canonical_id一覧）\n${JSON.stringify(CATEGORY_TAXONOMY)}`
      : '';
    return {
      system: PROMPT_L1 + taxonomyBlock,
      user:   `ユーザー入力：「${userText}」\n\n地理的な条件は重要な順に、上限を超える分も含めてすべて conditions 配列に入れてください（システムが上限${maxC}件を適用し、超過分はユーザーへ通知します）。地図データで判定できない非地理的な特徴は unsupported_features 配列に入れてください（confirmation では触れない。JSが決定的に通知します）。${langNote}${noConfirm}${hint}QuerySchema JSONのみを返してください。`,
    };
  }

  _buildL2_1Prompt(groups) {
    if (typeof PROMPT_L2_1 === 'undefined') throw new Error('PROMPT_L2_1 not loaded');
    const payload = groups.map(g => ({
      key:          g.key,
      intent:       g.intent,
      poi_category: g.poi_category,
      class:        g.class,
    }));
    return {
      system: PROMPT_L2_1,
      user:   `グループ:\n${JSON.stringify(payload, null, 0)}\n\n各グループについて、意図と明確に異なるカテゴリだけを remove した結果を {"<key>":{"remove_poi_category":[...],"remove_class":[...]}, ...} 形式で返してください。迷ったら remove しない。JSONのみ。`,
    };
  }

  _buildL2_2Prompt(intentLabel, candidates) {
    if (typeof PROMPT_L2_2 === 'undefined') throw new Error('PROMPT_L2_2 not loaded');
    const list = candidates.map(c => `{"id":${JSON.stringify(c.id)},"name":${JSON.stringify(c.name ?? '')}}`).join('\n');
    return {
      system: PROMPT_L2_2,
      user:   `探しているもの（意図）：${intentLabel}\n\n候補:\n${list}\n\n各候補が「意図そのもの（意図のインスタンス）か」を判定し、{"definitely":[...],"probably":[...],"no":[...]} 形式でIDを返してください。unknown（判断つかない）は記載不要＝未記載はunknown扱い。JSONのみ。`,
    };
  }
}
