/**
 * Emergency Location Finder - Main Application
 *
 * Orchestrates UI, Mapbox GL JS map, and Claude AI agent.
 * Provides frontend map-visualization tools to Claude alongside
 * the data-fetching tools from MapboxMCPClient.
 *
 * Based on spec §5: フロントエンド地図連動仕様
 *
 * Modeled after JapanDayTripApp from the reference project,
 * but self-contained (no @mapdemos/ai-framework dependency).
 *
 * Requires (loaded via script tags before this file):
 *   config.js, prompts/prompt.js,
 *   modules/spatial-utils.js, modules/mapbox-mcp.js
 */

class LocationFinderApp {

  constructor() {
    this.config    = CONFIG;
    this.mapboxMCP = null;  // initialized in initialize()

    // Map state
    this.map              = null;
    this.candidateMarkers = [];
    this.finalMarker      = null;
    this._mapLayerRegistry = []; // { layers:[{id,type}], sources:[id], gen:N }
    this._mapGen           = 0;  // current generation (increments each user send)

    // Conversation history for Claude
    this.messages = [];

    // Language state
    this._lang = 'ja';

    // Debug step mode
    this._debugMode       = false;
    this._debugStepResolve = null;

    // 吹き出しラベルのLINE風グルーピング：直前の話者カテゴリ('user'|'l0'|'proc'|'error')。
    // 同じカテゴリが連続する時はラベルを省略する（_appendAgentLabel参照）。
    this._lastAgentCategory = null;

    // Hint system
    this._hintResolve = null;
    // 本体入力欄に統合した「自由入力の回答待ち」ルータ（refine/絞り込み/確認）。保留中は
    // _handleSend がここへ回答を流す。選択パネルの resolver も停止/クリア時の解放用に保持。
    this._pendingInputResolver = null;
    this._choiceResolve = null;

    // Probable area
    this._probableAreaActive = false;

    // Current agent loop turn (for layer metadata)
    this._currentTurn = 0;

    // Flag: finalize_location_marker was called during the current loop
    this._finalizedDuringLoop = false;

    // Condition tracking for mechanical match_level determination
    this._conditionTracker = []; // [{passed: Set<name>}]
    this._lastProximity    = null; // [lng, lat] for distance sorting

  }

  // ═══════════════════════════════════════════════════════════════
  // Initialization
  // ═══════════════════════════════════════════════════════════════

  async initialize() {
    try {
      // 1. Init Mapbox MCP (data-fetching tools)
      this.mapboxMCP = new MapboxMCPClient(this.config, this);
      await this.mapboxMCP.initialize();

      // 2. Init Mapbox GL JS map — 地図ONの時だけ生成（OFF起動ならWebGL/タイルを立ち上げない）
      this._mapOff = this._readMapOffPref();
      if (!this._mapOff) await this._ensureMap();

      // 2b. 処理ビュー（tool-status/proc-note吹き出し）ON/OFF。既定ON（詳細モード）。
      this._processingViewOff = this._readUIPref('processingViewOff', false);

      // 2c. 会話エージェント(L0)の音声読み上げ（ブラウザTTS）。既定OFF。
      this._voiceOn = this._readUIPref('voiceOn', false);

      // 3. Wire up UI event listeners
      this._setupEventListeners();

      // 4. Restore saved model prefs + wire settings modal + badge
      this._initSettings();

      // 5. Init JS-driven QueryEngine (new architecture)
      this._initQueryEngine();

      // 6. Welcome message (bilingual via LANG) — L0の固定挨拶（LLM呼び出しではなく決め打ち文言）
      this.addMessage('l0', LANG[this._lang].welcome);

      // Build version in header (キャッシュで古いJSを読んでいないかの確認用)
      const verEl = document.getElementById('app-version');
      if (verEl) verEl.textContent = `v${this.config.APP_VERSION || '?'}`;

    } catch (err) {
      console.error('[App] initialize() failed:', err);
      this.addMessage('error', `初期化エラー: ${err.message}`);
    }
  }

  _initQueryEngine() {
    const llm = new LLMClient(this.config);
    const ui  = this._buildUICallbacks();
    this.queryEngine = new QueryEngine({ mcp: this.mapboxMCP, llm, ui, config: this.config });
  }

  /** Wire the ⚙️ settings modal (per-role model selection) + restore saved prefs. */
  _initSettings() {
    // Restore saved prefs (migrate old single {L1,L2} → {L1,L2_1,L2_2}: L2 was the
    // target-relevance model, so it maps to L2_2; L2_1 defaults to Haiku).
    try {
      const saved = JSON.parse(localStorage.getItem('geonator_models') || '{}');
      if (saved.L0)   this.config.L0_MODEL   = saved.L0;   // L0（会話マネジメント）
      if (saved.L1)   this.config.L1_MODEL   = saved.L1;   // L1-2（クエリ解析）
      if (saved.L1c)  this.config.L1_CONFIRM_MODEL = saved.L1c; // L1-1（確認文の先出し・非活性）
      if (saved.L1_3) this.config.L1_3_MODEL = saved.L1_3; // L1-3（広域の絞り込み提案）
      if (saved.L2_1) this.config.L2_1_MODEL = saved.L2_1;
      if (saved.L2_2) this.config.L2_2_MODEL = saved.L2_2;
      else if (saved.L2) this.config.L2_2_MODEL = saved.L2; // legacy key
      if (saved.L3) this.config.L3_MODEL = saved.L3;
    } catch (_) {}
    // L2-1 behavior: category=null handling (separate from model prefs)
    try {
      const b = JSON.parse(localStorage.getItem('geonator_l2_1') || '{}');
      if (typeof b.keepNull === 'boolean') this.config.L2_1_KEEP_NULL_CATEGORY = b.keepNull;
    } catch (_) {}
    // Search behavior: max conditions (0-5), fragment-merge give-up threshold (3-7)
    try {
      const b = JSON.parse(localStorage.getItem('geonator_search') || '{}');
      if (Number.isFinite(b.maxConditions)) this.config.MAX_CONDITIONS = Math.max(0, Math.min(5, b.maxConditions));
      if (Number.isFinite(b.fragmentMergeMaxTries)) this.config.FRAGMENT_MERGE_MAX_TRIES = Math.max(3, Math.min(7, b.fragmentMergeMaxTries));
    } catch (_) {}
    // Judgement mode: hard/soft for same_building & floors
    try {
      const b = JSON.parse(localStorage.getItem('geonator_judge') || '{}');
      if (b.sameBuilding === 'hard' || b.sameBuilding === 'soft') this.config.SAME_BUILDING_MODE = b.sameBuilding;
      if (b.floors === 'hard' || b.floors === 'soft')             this.config.FLOORS_MODE       = b.floors;
    } catch (_) {}
    // Distance judgement mode: isochrone(既定・正確) or circle approximation(高速)
    try {
      const b = JSON.parse(localStorage.getItem('geonator_distance') || '{}');
      if (typeof b.useIsochrone === 'boolean') this.config.useIsochrone = b.useIsochrone;
    } catch (_) {}
    // Category tag search: poi_categoryフィルタ(JS辞書→LLMフォールバック)を使うか
    try {
      const b = JSON.parse(localStorage.getItem('geonator_category') || '{}');
      if (typeof b.useCategorySearch === 'boolean') this.config.useCategorySearch = b.useCategorySearch;
    } catch (_) {}
    // Mapbox検索結果をAIに送るか（ライセンス対応。既定ON＝従来通り）
    try {
      const b = JSON.parse(localStorage.getItem('geonator_ai_mapbox') || '{}');
      if (typeof b.useAIOnMapboxData === 'boolean') this.config.useAIOnMapboxData = b.useAIOnMapboxData;
    } catch (_) {}

    const l0Sel  = document.getElementById('l0ModelSelect');
    const l1Sel  = document.getElementById('l1ModelSelect');
    const l1cSel = document.getElementById('l1ConfirmModelSelect');
    const l1_3Sel = document.getElementById('l1_3ModelSelect');
    const l21Sel = document.getElementById('l2_1ModelSelect');
    const l22Sel = document.getElementById('l2_2ModelSelect');
    const l3Sel  = document.getElementById('l3ModelSelect');
    const nullSel = document.getElementById('l2_1NullSelect');
    const maxCondSel = document.getElementById('maxConditionsSelect');
    const fragMaxSel = document.getElementById('fragmentMergeMaxTriesSelect');
    const sbModeSel  = document.getElementById('sameBuildingModeSelect');
    const flModeSel  = document.getElementById('floorsModeSelect');
    const isoSel     = document.getElementById('useIsochroneSelect');
    const catSel     = document.getElementById('useCategorySearchSelect');
    const aiMapboxSel = document.getElementById('useAIOnMapboxDataSelect');
    const modal  = document.getElementById('settingsModal');
    if (l0Sel)  l0Sel.value  = this.config.L0_MODEL;
    if (l1Sel)  l1Sel.value  = this.config.L1_MODEL;
    if (l1cSel) l1cSel.value = this.config.L1_CONFIRM_MODEL;
    if (l1_3Sel) l1_3Sel.value = this.config.L1_3_MODEL;
    if (l21Sel) l21Sel.value = this.config.L2_1_MODEL;
    if (l22Sel) l22Sel.value = this.config.L2_2_MODEL;
    if (l3Sel)  l3Sel.value  = this.config.L3_MODEL;
    if (nullSel) nullSel.value = this.config.L2_1_KEEP_NULL_CATEGORY === false ? 'exclude' : 'include';
    if (maxCondSel) maxCondSel.value = String(this.config.MAX_CONDITIONS);
    if (fragMaxSel) fragMaxSel.value = String(this.config.FRAGMENT_MERGE_MAX_TRIES);
    if (sbModeSel) sbModeSel.value = this.config.SAME_BUILDING_MODE ?? 'hard';
    if (flModeSel) flModeSel.value = this.config.FLOORS_MODE ?? 'hard';
    if (isoSel) isoSel.value = this.config.useIsochrone === false ? 'off' : 'on';
    if (catSel) catSel.value = this.config.useCategorySearch === false ? 'off' : 'on';
    if (aiMapboxSel) aiMapboxSel.value = this.config.useAIOnMapboxData === false ? 'off' : 'on';
    this._markRecommendedModels(); // 各役割の推奨モデルに「（推奨）」を付す

    const persist = () => {
      try {
        localStorage.setItem('geonator_models', JSON.stringify({
          L0: this.config.L0_MODEL,
          L1: this.config.L1_MODEL, L1c: this.config.L1_CONFIRM_MODEL, L1_3: this.config.L1_3_MODEL,
          L2_1: this.config.L2_1_MODEL, L2_2: this.config.L2_2_MODEL, L3: this.config.L3_MODEL,
        }));
      } catch (_) {}
    };
    const persistNull = () => {
      try { localStorage.setItem('geonator_l2_1', JSON.stringify({ keepNull: this.config.L2_1_KEEP_NULL_CATEGORY })); } catch (_) {}
    };
    const persistSearch = () => {
      try { localStorage.setItem('geonator_search', JSON.stringify({ maxConditions: this.config.MAX_CONDITIONS, fragmentMergeMaxTries: this.config.FRAGMENT_MERGE_MAX_TRIES })); } catch (_) {}
    };
    const persistJudge = () => {
      try { localStorage.setItem('geonator_judge', JSON.stringify({ sameBuilding: this.config.SAME_BUILDING_MODE, floors: this.config.FLOORS_MODE })); } catch (_) {}
    };
    const persistDistance = () => {
      try { localStorage.setItem('geonator_distance', JSON.stringify({ useIsochrone: this.config.useIsochrone })); } catch (_) {}
    };
    const persistCategory = () => {
      try { localStorage.setItem('geonator_category', JSON.stringify({ useCategorySearch: this.config.useCategorySearch })); } catch (_) {}
    };
    const persistAIMapbox = () => {
      try { localStorage.setItem('geonator_ai_mapbox', JSON.stringify({ useAIOnMapboxData: this.config.useAIOnMapboxData })); } catch (_) {}
    };
    l0Sel?.addEventListener('change',  e => { this.config.L0_MODEL   = e.target.value; persist(); });
    l1Sel?.addEventListener('change',  e => { this.config.L1_MODEL   = e.target.value; persist(); });
    l1cSel?.addEventListener('change', e => { this.config.L1_CONFIRM_MODEL = e.target.value; persist(); });
    l1_3Sel?.addEventListener('change', e => { this.config.L1_3_MODEL = e.target.value; persist(); });
    l21Sel?.addEventListener('change', e => { this.config.L2_1_MODEL = e.target.value; persist(); });
    l22Sel?.addEventListener('change', e => { this.config.L2_2_MODEL = e.target.value; persist(); });
    l3Sel?.addEventListener('change',  e => { this.config.L3_MODEL   = e.target.value; persist(); });
    nullSel?.addEventListener('change', e => { this.config.L2_1_KEEP_NULL_CATEGORY = e.target.value !== 'exclude'; persistNull(); });
    maxCondSel?.addEventListener('change', e => { this.config.MAX_CONDITIONS = parseInt(e.target.value, 10); persistSearch(); });
    fragMaxSel?.addEventListener('change', e => { this.config.FRAGMENT_MERGE_MAX_TRIES = parseInt(e.target.value, 10); persistSearch(); });
    sbModeSel?.addEventListener('change', e => { this.config.SAME_BUILDING_MODE = e.target.value; persistJudge(); });
    flModeSel?.addEventListener('change', e => { this.config.FLOORS_MODE       = e.target.value; persistJudge(); });
    isoSel?.addEventListener('change', e => { this.config.useIsochrone = e.target.value !== 'off'; persistDistance(); });
    catSel?.addEventListener('change', e => { this.config.useCategorySearch = e.target.value !== 'off'; persistCategory(); });
    aiMapboxSel?.addEventListener('change', e => { this.config.useAIOnMapboxData = e.target.value !== 'off'; persistAIMapbox(); });

    // Tab switching (基本 / スコア / 判定方式)
    const tabs  = Array.from(document.querySelectorAll('.settings-tab'));
    const pages = Array.from(document.querySelectorAll('.settings-tabpage'));
    tabs.forEach(tab => tab.addEventListener('click', () => {
      const key = tab.dataset.stab;
      tabs.forEach(t => t.classList.toggle('active', t === tab));
      pages.forEach(p => { p.style.display = p.dataset.stabpage === key ? '' : 'none'; });
    }));

    this._initScoringSettings();

    // Single "↺ すべてデフォルトに戻す" — models + scoring weights + decisiveness at once.
    // 全ロール gpt-5-mini 既定（geonator_gpt_live は単一モデル運用）。
    const GPT5_MINI = 'gpt-5-mini';
    const MODEL_DEFAULTS = { L0: GPT5_MINI, L1: GPT5_MINI, L1c: GPT5_MINI, L1_3: GPT5_MINI, L2_1: GPT5_MINI, L2_2: GPT5_MINI, L3: GPT5_MINI };
    document.getElementById('settingsResetBtn')?.addEventListener('click', () => {
      this.config.L0_MODEL   = MODEL_DEFAULTS.L0;
      this.config.L1_MODEL   = MODEL_DEFAULTS.L1;
      this.config.L1_CONFIRM_MODEL = MODEL_DEFAULTS.L1c;
      this.config.L1_3_MODEL = MODEL_DEFAULTS.L1_3;
      this.config.L2_1_MODEL = MODEL_DEFAULTS.L2_1;
      this.config.L2_2_MODEL = MODEL_DEFAULTS.L2_2;
      this.config.L3_MODEL   = MODEL_DEFAULTS.L3;
      this.config.L2_1_KEEP_NULL_CATEGORY = false; // default: exclude null-category candidates (strict)
      this.config.MAX_CONDITIONS = 3;              // default condition cap
      this.config.FRAGMENT_MERGE_MAX_TRIES = 5;    // default fragment-merge give-up threshold
      this.config.SAME_BUILDING_MODE = 'hard';     // default: hard filter
      this.config.FLOORS_MODE        = 'hard';     // default: hard filter
      this.config.useIsochrone       = true;       // default: isochrone(正確)
      this.config.useCategorySearch  = true;       // default: poi_categoryフィルタON
      this.config.useAIOnMapboxData  = true;       // default: AIにMapbox結果を送る(ON)
      if (l0Sel)  l0Sel.value  = MODEL_DEFAULTS.L0;
      if (l1Sel)  l1Sel.value  = MODEL_DEFAULTS.L1;
      if (l1cSel) l1cSel.value = MODEL_DEFAULTS.L1c;
      if (l1_3Sel) l1_3Sel.value = MODEL_DEFAULTS.L1_3;
      if (l21Sel) l21Sel.value = MODEL_DEFAULTS.L2_1;
      if (l22Sel) l22Sel.value = MODEL_DEFAULTS.L2_2;
      if (l3Sel)  l3Sel.value  = MODEL_DEFAULTS.L3;
      if (nullSel) nullSel.value = 'exclude';
      if (maxCondSel) maxCondSel.value = '3';
      if (fragMaxSel) fragMaxSel.value = '5';
      if (sbModeSel) sbModeSel.value = 'hard';
      if (flModeSel) flModeSel.value = 'hard';
      if (isoSel) isoSel.value = 'on';
      if (catSel) catSel.value = 'on';
      if (aiMapboxSel) aiMapboxSel.value = 'on';
      try { localStorage.removeItem('geonator_models'); localStorage.removeItem('geonator_l2_1'); localStorage.removeItem('geonator_search'); localStorage.removeItem('geonator_judge'); localStorage.removeItem('geonator_distance'); localStorage.removeItem('geonator_category'); localStorage.removeItem('geonator_ai_mapbox'); } catch (_) {}
      this._resetScoring?.(); // weights + decisiveness (defined in _initScoringSettings)
    });

    document.getElementById('settingsBtn')?.addEventListener('click', () => {
      if (modal) modal.style.display = 'flex';
    });
    document.getElementById('settingsCloseBtn')?.addEventListener('click', () => {
      if (modal) modal.style.display = 'none';
    });
    modal?.addEventListener('click', e => { if (e.target === modal) modal.style.display = 'none'; });
  }

  /** localStorageの'geonator_ui'ブロブから1個の設定値を読む（無ければdefaultValue）。
   *  複数のUIトグル（地図・処理ビュー等）が同じキーを共有するため、読み取りを共通化。 */
  _readUIPref(key, defaultValue) {
    try {
      const ui = JSON.parse(localStorage.getItem('geonator_ui') || '{}');
      if (key in ui) return ui[key];
    } catch (_) {}
    return defaultValue;
  }

  /** localStorageの'geonator_ui'ブロブに1個の設定値をマージ保存する（他キーを消さない）。 */
  _persistUIPref(patch) {
    try {
      const cur = JSON.parse(localStorage.getItem('geonator_ui') || '{}');
      localStorage.setItem('geonator_ui', JSON.stringify({ ...cur, ...patch }));
    } catch (_) {}
  }

  /** localStorage から地図OFF設定を読む（初期化で地図生成の要否判断に使う）。
   *  明示設定があればそれを尊重。無ければスマホ幅は既定OFF（スマホ向け軽量表示）。 */
  _readMapOffPref() {
    try {
      const ui = JSON.parse(localStorage.getItem('geonator_ui') || '{}');
      if (typeof ui.mapOff === 'boolean') return ui.mapOff;
    } catch (_) {}
    return (window.matchMedia?.('(max-width: 768px)')?.matches) ?? (window.innerWidth <= 768);
  }

  /** 地図が「有効（ON かつ生成済み）」か。描画系はこれが真の時だけ実行する。 */
  _mapActive() { return !this._mapOff && !!this.map; }

  /** トグル。ONにする時はここで地図生成を保証（遅延生成）。 */
  async _toggleMap() {
    const off = !this._mapOff;
    this._setMapOff(off);              // 先にDOM反映（パネル表示→コンテナ幅を確定させてから生成）
    if (!off) await this._ensureMap(); // OFF→ON: 未生成なら生成（初回もサイズ確定済みで生成）
  }

  /** 地図表示ON/OFFのDOM反映。OFFで .map-off を付け対話パネルを中央表示。ON復帰時は resize。 */
  _setMapOff(off) {
    this._mapOff = !!off;
    document.querySelector('.app-container')?.classList.toggle('map-off', this._mapOff);
    const btn = document.getElementById('mapToggleBtn');
    if (btn) btn.textContent = this._mapOff ? LANG[this._lang].mapShow : LANG[this._lang].mapHide;
    this._persistUIPref({ mapOff: this._mapOff });
    // 再表示時: 非表示中はコンテナ幅が0なので mapbox の再計算が必要
    if (!this._mapOff && this.map) setTimeout(() => { try { this.map.resize(); } catch (_) {} }, 60);
  }

  /** トグル。処理ビューOFF＝tool-status(処理時間・トークン内訳)とproc-note(除外事項・仮定の
   *  申し送り)の吹き出しを隠す（候補パネル・選択肢パネルは対象外・常時表示のまま）。
   *  既定はON（詳細モード）。エンジンの判定・検索ロジックには一切触れない、純粋な表示切替。 */
  _toggleProcessingView() {
    this._setProcessingViewOff(!this._processingViewOff);
  }

  _setProcessingViewOff(off) {
    this._processingViewOff = !!off;
    const btn = document.getElementById('processingViewToggleBtn');
    if (btn) btn.textContent = this._processingViewOff ? LANG[this._lang].procViewOff : LANG[this._lang].procViewOn;
    this._persistUIPref({ processingViewOff: this._processingViewOff });
  }

  /** トグル。会話エージェント(L0)の吹き出しをブラウザのText-to-Speechで読み上げるか。
   *  既定OFF。純粋な表示層の追加機能で、エンジンの判定・検索ロジックには一切触れない。 */
  _toggleVoice() {
    this._setVoiceOn(!this._voiceOn);
  }

  _setVoiceOn(on) {
    this._voiceOn = !!on;
    const btn = document.getElementById('voiceToggleBtn');
    if (btn) btn.textContent = this._voiceOn ? LANG[this._lang].voiceOn : LANG[this._lang].voiceOff;
    this._persistUIPref({ voiceOn: this._voiceOn });
    if (!this._voiceOn) { try { window.speechSynthesis?.cancel(); } catch (_) {} }
  }

  /** L0の発話テキストをブラウザTTSで読み上げる（_voiceOn時のみ・失敗しても無視＝会話フローに影響なし）。
   *  会話吹き出し用のMarkdown軽量記法(**太字**・`code`・改行)を読み上げ前に平文化する。 */
  _speak(text) {
    if (!this._voiceOn || !text || typeof window.speechSynthesis === 'undefined') return;
    try {
      const plain = String(text)
        .replace(/\*\*(.*?)\*\*/g, '$1')
        .replace(/`(.*?)`/g, '$1')
        .replace(/\n+/g, ' ')
        .trim();
      if (!plain) return;
      window.speechSynthesis.cancel(); // 前の発話が残っていれば打ち切って新しい発話を優先
      const u = new SpeechSynthesisUtterance(plain);
      u.lang = this._lang === 'en' ? 'en-US' : 'ja-JP';
      window.speechSynthesis.speak(u);
    } catch (_) {}
  }

  /**
   * 音声対話モード（GPT Realtime）のON/OFFトグル。ONにするとマイク許可→WebRTC接続し、
   * 会話全体をRealtimeに委ねる（search_locationツール経由で_execVoiceQueryを呼ぶだけ、
   * L1〜L3の検索ロジックは無改修）。OFF中はテキストチャットが従来通り使える。
   */
  async _toggleVoiceMode() {
    if (this._voiceConvoActive) {
      this._realtimeVoice?.stop();
      return;
    }
    if (this._querying) return; // テキスト処理中は開始しない（排他）
    this._realtimeVoice = new RealtimeVoice(this.config, {
      onToolCall: (queryText) => this._execVoiceQuery(queryText),
      onStatus: (state, detail) => this._setVoiceConvoStatus(state, detail),
    });
    try {
      await this._realtimeVoice.start();
    } catch (err) {
      console.error('[voice] start failed:', err);
    }
  }

  /**
   * Realtimeとの会話をリセットしてやり直す（接続を切って即座に新規接続し直す＝会話履歴が
   * サーバー側でクリアされる）。マイク権限は既に取得済みなので再接続は速い想定。
   */
  async _restartVoiceConversation() {
    if (!this._voiceConvoActive) return;
    this._realtimeVoice?.stop(); // 同期的に 'stopped' 状態へ（_voiceConvoActive=false）
    await this._toggleVoiceMode(); // 直後に新規接続を開始
  }

  /** 音声対話の接続状態に応じてUI（マイクボタン・チャット履歴・テキスト入力欄・参考文例）を更新する。 */
  _setVoiceConvoStatus(state, detail) {
    const btn = document.getElementById('voiceModeBtn');
    const status = document.getElementById('voiceStatus');
    const chatMessages = document.getElementById('chatMessages');
    const examples = document.getElementById('examplesArea');
    const voiceModeExtras = document.getElementById('voiceModeExtras');
    const en = this._lang === 'en';
    const wasActive = this._voiceConvoActive;
    this._voiceConvoActive = (state === 'connecting' || state === 'connected');
    btn?.classList.toggle('active', this._voiceConvoActive);
    // 音声モード中はテキスト入力を非表示/無効化（既存のテキストチャット操作と競合させない）。
    this._setChatInputDisabled(this._voiceConvoActive);
    const input = document.getElementById('chatInput');
    if (input) input.style.display = this._voiceConvoActive ? 'none' : '';
    if (status) {
      const label = {
        connecting: en ? 'Connecting…' : '接続中…',
        connected:  en ? '🎙️ Listening (voice mode)' : '🎙️ 音声対話モード中（話しかけてください）',
        error:      en ? `Voice error: ${detail?.message || detail || ''}` : `音声モードエラー: ${detail?.message || detail || ''}`,
        stopped:    '',
      }[state] || '';
      status.textContent = label;
      status.style.display = label ? '' : 'none';
    }
    // 音声モード中はテキストのチャット履歴（過去の挨拶吹き出し等）を隠す。音声会話はRealtimeが
    // 読み上げるだけで、既存の'l0'/'assistant'等の吹き出し表示には乗らないため、残っていると
    // 無関係なテキストが見えてしまう（履歴自体は消さない＝音声モードを抜ければ元通り見える）。
    if (chatMessages) chatMessages.style.display = this._voiceConvoActive ? 'none' : '';
    // 音声モード中はクリックできる文例チップの代わりに、参考文例＋対話リセットボタン
    // （voiceModeExtras、flex:1でchatMessagesの代わりに残り空間を埋める）を出す。
    if (examples) examples.style.display = this._voiceConvoActive ? 'none' : '';
    if (voiceModeExtras) voiceModeExtras.style.display = this._voiceConvoActive ? 'flex' : 'none';
    if (!wasActive && this._voiceConvoActive) this._renderVoiceExamples();
    if (state === 'stopped' || state === 'error') {
      this._realtimeVoice = null;
    }
  }

  /**
   * 音声モード用の参考文例を1ブロックにまとめて描画する（タップ不可、「質問例：xxx、yyy、…」形式）。
   * 内容は examplesArea の既存チップ(data-q-ja/data-q-en)をそのまま複製する＝文例の二重管理を避ける。
   */
  _renderVoiceExamples() {
    const target = document.getElementById('voiceExamplesArea');
    if (!target) return;
    const en = this._lang === 'en';
    const chips = document.querySelectorAll('#examplesArea .example-chip');
    const items = Array.from(chips).map(btn => (en ? (btn.dataset.qEn || btn.dataset.qJa) : btn.dataset.qJa) || '');
    const prefix = en ? 'Example phrases: ' : '質問例：';
    target.innerHTML = `<div class="voice-examples-block"><b>${_esc(prefix)}</b>${_esc(items.join(en ? ' / ' : '、'))}</div>`;
  }

  /** 地図OFF時に候補パネルへ差し込む静的地図URL（Static Images API）。上位5件をティア色ピンで。
   *  色は共有 TIER_STYLE、bbox は1次検索の _lastResultBbox を使い、interactive と表示を揃える。 */
  _buildStaticMapUrl(candidates) {
    const token = this.config.MAPBOX_ACCESS_TOKEN;
    const style = (this.config.MAP_STYLE || '').replace('mapbox://styles/', '');
    if (!token || !style) return null;
    const top = (candidates || [])
      .filter(c => (c.longitude ?? c.lng) != null && (c.latitude ?? c.lat) != null)
      .slice(0, 5); // 注記どおり上位5件まで
    if (!top.length) return null;
    const TIER = LocationFinderApp.TIER_STYLE;
    const pins = top.map((c, i) => {
      const lng = (c.longitude ?? c.lng).toFixed(5), lat = (c.latitude ?? c.lat).toFixed(5);
      const color = (TIER[c._tier]?.color || TIER.none.color).replace('#', '');
      return `pin-s-${i + 1}+${color}(${lng},${lat})`; // ラベル=順位(1〜5)、色=ティア
    }).join(',');
    const view = this._staticView(top, this._lastResultBbox);
    // サムネイル用途なので標準解像度（@2xは実質4倍pxで重い）。320x180でさらに軽量化。
    return `https://api.mapbox.com/styles/v1/${style}/static/${pins}/${view}/320x180?access_token=${token}`;
  }

  /** 静的地図の視野: ピンが固まっていれば 'auto'（フィット）、散っていれば1次検索bbox（軽くパディング）。 */
  _staticView(pins, bbox) {
    const lls = pins.map(c => [c.longitude ?? c.lng, c.latitude ?? c.lat]);
    if (!bbox || bbox.length < 4) return 'auto';
    const pW = Math.max(...lls.map(p => p[0])) - Math.min(...lls.map(p => p[0]));
    const pH = Math.max(...lls.map(p => p[1])) - Math.min(...lls.map(p => p[1]));
    const bW = Math.abs(bbox[2] - bbox[0]) || 1, bH = Math.abs(bbox[3] - bbox[1]) || 1;
    if (Math.max(pW / bW, pH / bH) < 0.35) return 'auto'; // 固まってる → autoでフィット
    const padLng = bW * 0.06, padLat = bH * 0.06;         // 枠固定: 端の切れ防止
    return `[${(bbox[0] - padLng).toFixed(5)},${(bbox[1] - padLat).toFixed(5)},${(bbox[2] + padLng).toFixed(5)},${(bbox[3] + padLat).toFixed(5)}]`;
  }

  /** 各役割の推奨モデル（＝既定）のオプションに「（推奨）」を付す。言語に追従。 */
  _markRecommendedModels() {
    const suffix = this._lang === 'en' ? ' (Recommended)' : '（推奨）';
    // MODEL_DEFAULTS と一致させること（役割ごとの既定＝推奨）。geonator_gpt_liveは全ロール gpt-5-mini 単一運用。
    const rec = {
      l0ModelSelect:   'gpt-5-mini',      // L0 会話マネジメント
      l1ConfirmModelSelect: 'gpt-5-mini', // L1-1 確認文（非活性）
      l1ModelSelect:   'gpt-5-mini',      // L1-2 解析
      l1_3ModelSelect: 'gpt-5-mini',      // L1-3 広域絞り込み提案
      l2_1ModelSelect: 'gpt-5-mini',
      l2_2ModelSelect: 'gpt-5-mini',      // L2-2 関連性
      l3ModelSelect:   'gpt-5-mini',
    };
    const label = (v) => v;
    for (const [id, recVal] of Object.entries(rec)) {
      const sel = document.getElementById(id);
      if (!sel) continue;
      for (const opt of sel.options) {
        opt.textContent = label(opt.value) + (opt.value === recVal ? suffix : '');
      }
    }
  }

  /**
   * Scoring settings UI (2 of the 3 modal sections):
   *  - スコアの重みづけ: 3 weight sliders that ALWAYS sum to 100% (moving one
   *    redistributes the other two proportionally). Stored as fractions summing to 1.0.
   *  - 結論の出し方: 言い切り度 slider (separate control, not a weight).
   * Exposes this._resetScoring() so the single "↺ すべてデフォルトに戻す" button
   * (wired in _initSettings) can restore weights + decisiveness together.
   * Values live in CONFIG (read by QueryEngine on the NEXT search) + persist to localStorage.
   */
  _initScoringSettings() {
    const DEFAULTS = { wRel: 0.30, wCond: 0.50, wAnchor: 0.20, dec: 1.0 };
    const WKEYS = ['SCORE_WEIGHT_RELEVANCE', 'SCORE_WEIGHT_CONDITION', 'SCORE_WEIGHT_ANCHOR'];

    // Restore saved scoring prefs
    try {
      const s = JSON.parse(localStorage.getItem('geonator_scoring') || '{}');
      if (typeof s.wRel    === 'number') this.config.SCORE_WEIGHT_RELEVANCE = s.wRel;
      if (typeof s.wCond   === 'number') this.config.SCORE_WEIGHT_CONDITION = s.wCond;
      if (typeof s.wAnchor === 'number') this.config.SCORE_WEIGHT_ANCHOR    = s.wAnchor;
      if (typeof s.dec     === 'number') this.config.SCORE_DECISIVENESS     = s.dec;
    } catch (_) {}

    const el = id => document.getElementById(id);
    const wSlider = { SCORE_WEIGHT_RELEVANCE: el('wRelSlider'), SCORE_WEIGHT_CONDITION: el('wCondSlider'), SCORE_WEIGHT_ANCHOR: el('wAnchorSlider') };
    const wVal    = { SCORE_WEIGHT_RELEVANCE: el('wRelVal'),    SCORE_WEIGHT_CONDITION: el('wCondVal'),    SCORE_WEIGHT_ANCHOR: el('wAnchorVal') };
    const decSlider = el('decisivenessSlider'), decVal = el('decisivenessVal');

    // Integer percentages summing to exactly 100 (largest-remainder rounding).
    const pctInts = fracs => {
      const raw = fracs.map(f => f * 100);
      const out = raw.map(Math.floor);
      let rem = 100 - out.reduce((a, b) => a + b, 0);
      const order = raw.map((r, i) => [r - Math.floor(r), i]).sort((a, b) => b[0] - a[0]);
      for (let k = 0; k < rem && k < order.length; k++) out[order[k][1]]++;
      return out;
    };

    const syncUI = () => {
      const w = WKEYS.map(k => this.config[k] ?? 0);
      const sum = w.reduce((a, b) => a + b, 0) || 1;
      const pct = pctInts(w.map(x => x / sum)); // render as shares of 100
      WKEYS.forEach((k, i) => {
        if (wSlider[k]) wSlider[k].value = String(pct[i]);
        if (wVal[k])    wVal[k].textContent = `${pct[i]}%`;
      });
      const d = this.config.SCORE_DECISIVENESS ?? 0.4;
      if (decSlider) decSlider.value = String(Math.round(d * 100));
      if (decVal)    decVal.textContent = `${LANG[this._lang]?.settings?.decLabel || '言い切り度'} ${Math.round(d * 100)}%`;
    };

    const persist = () => {
      try {
        localStorage.setItem('geonator_scoring', JSON.stringify({
          wRel: this.config.SCORE_WEIGHT_RELEVANCE, wCond: this.config.SCORE_WEIGHT_CONDITION,
          wAnchor: this.config.SCORE_WEIGHT_ANCHOR, dec: this.config.SCORE_DECISIVENESS,
        }));
      } catch (_) {}
    };

    // Redistribute so the 3 weights always sum to 1.0 (UI shows 100%).
    const setWeight = (changedKey, frac) => {
      frac = Math.max(0, Math.min(1, frac));
      const others = WKEYS.filter(k => k !== changedKey);
      const oldOther = others.map(k => this.config[k] ?? 0);
      const oldSum = oldOther[0] + oldOther[1];
      const remaining = 1 - frac;
      this.config[changedKey] = frac;
      if (oldSum > 1e-9) others.forEach((k, i) => { this.config[k] = remaining * (oldOther[i] / oldSum); });
      else               others.forEach(k => { this.config[k] = remaining / 2; });
    };

    WKEYS.forEach(k => {
      wSlider[k]?.addEventListener('input', e => { setWeight(k, Number(e.target.value) / 100); persist(); syncUI(); });
    });
    decSlider?.addEventListener('input', e => {
      this.config.SCORE_DECISIVENESS = Number(e.target.value) / 100; persist(); syncUI();
    });

    // Exposed for the global "reset all" button in _initSettings.
    this._resetScoring = () => {
      this.config.SCORE_WEIGHT_RELEVANCE = DEFAULTS.wRel;
      this.config.SCORE_WEIGHT_CONDITION = DEFAULTS.wCond;
      this.config.SCORE_WEIGHT_ANCHOR    = DEFAULTS.wAnchor;
      this.config.SCORE_DECISIVENESS     = DEFAULTS.dec;
      try { localStorage.removeItem('geonator_scoring'); } catch (_) {} // 次回ロードはconfig既定
      syncUI();
    };

    syncUI();
  }

  /**
   * Build the UICallbacks object that QueryEngine uses.
   * All DOM manipulation lives here; QueryEngine stays DOM-free.
   */
  _buildUICallbacks() {
    const self = this;
    // 検索の主要フェーズ（場所特定→候補収集→距離評価）に段階番号を付ける。query-engine.js側の
    // thinkingResolve/Collect/Eval文言（ja/en）と対応。絞り込み/探し直しループ(thinkingNarrow等)は
    // 発生回数が可変なので対象外＝番号を振らない（不正確な進捗表示になるため）。
    const THINKING_STEPS = {
      '場所を特定しています': 1, '候補を検索しています…': 1, '候補を集めています': 2, '条件との距離を評価しています': 3,
      'Locating the area': 1, 'Searching for candidates…': 1, 'Gathering candidates': 2, 'Evaluating distances & conditions': 3,
    };
    const THINKING_STEP_TOTAL = 3;
    const withStepPrefix = (label) => {
      const step = THINKING_STEPS[label];
      if (!step) return label;
      const prefix = self._lang === 'en' ? `Step ${step}/${THINKING_STEP_TOTAL}` : `ステップ${step}/${THINKING_STEP_TOTAL}`;
      return `${prefix}　${label}`;
    };
    return {
      showMessage(text) {
        self.addMessage('assistant', text);
      },
      // 音声モード専用フック：query-engine.jsが確度判定直後に呼ぶ（UIの描画には使わない）。
      // _execVoiceQuery()がこの値を読み取ってRealtimeへのツール戻り値を組み立てる。
      onResultsComputed(payload) {
        if (self._voiceMode) self._pendingVoiceResult = payload;
      },
      // L0（会話マネジメント）の発話。既存の assistant とは別ロール・別スタイルで表示する。
      // 検索ボックス経由（L0無しモード）ではチャット吹き出しの代わりに検索ボックス直下の
      // ミニパネルへ短いステータス文言として出す（対話パネルには一切書かない）。
      showL0Message(text) {
        if (self._searchBoxMode) { self._searchBoxShowStatus(text); return; }
        self.addMessage('l0', text);
        self._speak(text);
      },
      // L0の自然文コメントが非同期で後追い到着するまでの「入力中…」プレースホルダー。呼び出し元は
      // 戻り値のtokenを保持し、resolveL0Messageに渡すこと(次クエリの「考え中」と取り違えないため)。
      showL0Typing() {
        if (self._searchBoxMode) return null; // 検索ボックスモードはそもそもL0を呼ばない
        return self._showL0TypingPlaceholder();
      },
      // showL0Typing()のプレースホルダーを同じ位置で実文言に差し替える(末尾追加のshowL0Messageと違い、
      // 間に挟まった候補パネル/確定ボタンより後ろに飛ばない)。tokenが一致しなければ(次のクエリの
      // 「考え中」に置き換わっている等)そのプレースホルダーには触れず通常のaddMessageにフォールバック。
      resolveL0Message(text, token) {
        if (self._searchBoxMode) return;
        self._resolveL0Typing(text, token);
        self._speak(text);
      },
      // 処理エージェント発の申し送り事項（除外条件・rail/地下鉄の扱い等）。会話ではなく
      // エンジンの決定的な注記なので、L0とは別の処理エージェント系スタイル(アンバー)で表示する。
      // 処理ビューOFF時は非表示（会話モード向け・エンジンの判断自体には影響しない）。
      // 検索ボックスモードは対話パネルに何も書かない方針のためこちらも非表示。
      showProcessingNote(text) {
        if (self._searchBoxMode) return;
        if (self._processingViewOff) return;
        self.addMessage('proc-note', text);
      },
      showSearching(text) {
        const withStep = withStepPrefix(text);
        if (self._searchBoxMode) { self._searchBoxShowStatus(withStep); return; }
        self._updateThinking(withStep);
      },
      async showChoices(question, choices) {
        // 音声モード：ボタンを押せるUIが無いので、最有力候補(先頭)を自動選択して検索を継続する
        // （Realtimeが会話で絞り込みを担当するため、検索前の中間確認では止めない方針。v1スコープ）。
        if (self._voiceMode) return choices[0];
        if (self._searchBoxMode) return self._searchBoxShowChoices(question, choices);
        self._hideCancelBtn(); // ユーザー選択待ち＝処理は一旦ユーザーに委ねる→キャンセル不要
        const answer = await new Promise(resolve => {
          self.addMessage('l0', question);
          self._showChoicePanel(question, choices).then(resolve);
        });
        // 選択後は必ず解決処理（Search Box/Tilequery等）が続く → 無音区間を作らないよう考え中を再掲。
        // 直後に本流側の thinking(場所特定/収集…) が具体ラベルへ上書きする。結果描画で自動的に消える。
        self._showCancelBtn();
        self._showTypingIndicator();
        return answer;
      },
      async showHintInput(prompt, suggestions) {
        // 音声モード：自由入力を求める中間確認（不足情報の聞き返し等）も、ここでは何も答えず
        // スキップする。呼び出し元は「回答なし」を既存ロジックで妥当にフォールバックする
        // （例: 解釈候補なら元のスキーマのまま継続、不足必須項目なら検索失敗→0件扱い）。
        if (self._voiceMode) return null;
        if (self._searchBoxMode) return self._searchBoxShowHintInput(prompt, suggestions);
        self._hideCancelBtn(); // 入力待ち＝キャンセル不要
        const text = await new Promise(resolve => {
          self.addMessage('l0', prompt);
          self._showHintPanel(prompt, (text) => resolve(text), suggestions);
        });
        // 入力があれば再解析/再検索/絞り込みが続く → 考え中を再掲（skip=nullは後段の各フロー任せ）。
        if (text) { self._showCancelBtn(); self._showTypingIndicator(); }
        return text;
      },
      getLang() { return self._lang; },
      isDebug() { return self._debugMode; },
      debugStep(stepId, label, lines) {
        if (!self._debugMode) return Promise.resolve();
        return new Promise(resolve => self._showStepPanel(stepId, label, lines, resolve));
      },
      showResults(full, partial, none, conditionLabels, droppedNote) {
        // Tier-aware markers. QueryEngine set _tier + _matchInfo.score.
        self._renderTierMarkers([...full, ...partial, ...none]);

        // Candidate list in the dialogue panel (clickable + feedback for ground truth).
        // Result-count summary is not shown here — it's already covered by L0's message.
        self._renderCandidatePanel(full, partial, none, droppedNote);
        // 検索ボックスモードは結果が候補パネルに出た時点でミニパネルの「検索中…」表示は不要。
        if (self._searchBoxMode) self._searchBoxHide();
      },
      async showFeedback(proximityLabel, opts) {
        self._hideCancelBtn(); // フィードバック待ち＝キャンセル不要
        const action = await new Promise(resolve => {
          self._showFeedbackButtons(resolve, proximityLabel, opts);
        });
        // 「探し直す/更に絞る」は再処理が続く → 考え中を再掲。「終了(done)」は処理無しなので出さない。
        if (action && action !== 'done') { self._showCancelBtn(); self._showTypingIndicator(); }
        return action;
      },
      clearResults() {
        if (!self._mapActive()) return; // 地図OFF: 消すべき地図要素が無い
        self.clearMapElements();
        self._clearDebugLayers();
        self._removeProbableArea?.();
        if (self.finalMarker) { self.finalMarker.remove(); self.finalMarker = null; }
      },
      showProbableArea(candidates, message) { if (!self._mapActive()) return; self.showProbableArea(candidates, message); },

      // 1次検索bbox（within到達圏で絞られていればその値）を保持。地図OFF時の静的地図の枠に使う。
      setResultBbox(bbox) { self._lastResultBbox = bbox || null; },
      // 次の計算中に「今何をしているか」を再表示（次の吹き出しで自動的に消える）
      thinking(label) {
        const withStep = withStepPrefix(label);
        if (self._searchBoxMode) { self._searchBoxShowStatus(withStep || (self._lang === 'en' ? 'Searching…' : '検索中…')); return; }
        self._showTypingIndicator(withStep);
      },
      // キャンセルされたか（QueryEngineが各局面で確認し、途中で描画を止める）
      isCancelled() { return !!self._cancelled; },
      drawProximityPoints(points) {
        if (!self._mapActive()) return; // 地図OFF: 描画スキップ
        // proximityアンカー（基準点）の地図表示は無効化（分かりづらいとの指摘）。
        // 検索エリアは drawBBox(targetBbox/condBbox) で引き続き表示する。
        // アンカー由来の bbox だけは範囲把握に有用なので残す。
        (points || []).forEach(p => {
          if (p.bbox) self._dbgAddBbox(p.bbox);
        });
      },
      drawBBox(bbox) {
        if (!self._mapActive()) return; // 地図OFF: 描画スキップ
        if (bbox) self._dbgAddBbox(bbox);
      },
      // 候補多すぎ(overflow)→再アンカーで絞り込んだ後の検索bbox。デバッグモード時のみ表示。
      drawNarrowBBox(bbox) {
        if (!self._debugMode || !self._mapActive() || !bbox) return;
        self._drawNarrowBBox(bbox);
      },
      drawHits(items) {
        if (!self._mapActive()) return; // 地図OFF: 描画スキップ
        self._condLegend = []; // reset per run (target drawn first, conditions appended)
        (items || []).forEach(it => {
          const lng = it.longitude ?? it.lng;
          const lat = it.latitude  ?? it.lat;
          if (lng != null && lat != null) {
            self._dbgAddPoint('dbg-search-hits', 'searchHits', lng, lat, { name: it.name || '' });
          }
        });
        self._rebuildLegend();
      },
      drawConditionHits(items, ci = 0, label = '') {
        if (!self._mapActive()) return; // 地図OFF: 描画スキップ
        (items || []).forEach(it => {
          const lng = it.longitude ?? it.lng;
          const lat = it.latitude  ?? it.lat;
          if (lng != null && lat != null) {
            self._dbgAddPoint('dbg-tq-hits', 'tqHits', lng, lat, { name: it.name || '', ci });
          }
        });
        const P = LocationFinderApp.COND_PALETTE;
        (self._condLegend ||= []).push({ label: label || `条件${ci + 1}`, color: P[ci % P.length] });
        self._rebuildLegend();
      },
      // Tilequeryグリッド（各収集点の半径円）をデバッグ地図に描画。デバッグモード時のみ。
      // skipped = 穴skip等で問い合わせなかった点（別スタイルで表示）。
      drawGrid(circles, skipped) {
        if (!self._debugMode || !self._mapActive() || !self._dbg) return;
        console.log('[drawGrid] called', { debug: self._debugMode, mapActive: self._mapActive(), hasDbg: !!self._dbg, circles: circles?.length, skipped: skipped?.length });
        self._drawGridCircles(circles, skipped);
      },
      drawPolygons(features) {
        if (!self._mapActive() || !self._dbg || !features?.length) return;
        // Cap to keep the map readable / performant
        const capped = features.slice(0, 200);
        capped.forEach(f => { if (f?.geometry) self._dbg.evalPolys.features.push(f); });
        try { self.map.getSource('dbg-eval-polys')?.setData(self._dbg.evalPolys); } catch(_) {}
        document.getElementById('mapLegend').style.display = 'block';
      },
      fitToBBox(bbox) {
        if (!self._mapActive() || !bbox) return; // 地図OFF: スキップ
        try {
          self.map.fitBounds([[bbox[0], bbox[1]], [bbox[2], bbox[3]]], { padding: 80, duration: 900, maxZoom: 16 });
        } catch(_) {}
      },
      showDebugReport(report) {
        if (!self._debugMode || !report) return;
        // 生成された QuerySchema を JSON でモーダル表示（コピー可）するボタンを添える。
        const actions = report.schema ? [{
          label: self._lang === 'en' ? '🧬 QuerySchema JSON' : '🧬 QuerySchema JSON を表示',
          onClick: () => self._showSchemaModal(report.schema),
        }] : [];
        self.addMessage('debug', self._renderDebugReport(report), { actions });
      },
      // デバッグ専用の詳細メッセージ（エラー原因など）。通常モードでは何も出さない。
      showDebug(text) {
        if (!self._debugMode || !text) return;
        self.addMessage('debug', text);
      },
      showRunStats(stats) {
        if (!stats) return;
        // 結果表示前の「考え中」表示は_renderCandidatePanel側で既に消えている。ここで無条件に消すと
        // showResults直後に出したL0確度コメント用プレースホルダー(showL0Typing)まで消えてしまうため、
        // 明示的なhideは行わない（実文言到着時はaddMessageが自動的に消す）。
        const fmt = n => (n || 0).toLocaleString('ja-JP');
        const secs = (stats.ms / 1000).toFixed(1);
        const en = self._lang === 'en';
        const shortModel = m => (m || '').replace('claude-', '').replace(/-\d{8}$/, '');

        // ロール別トークン（0回は除外）＋ モデル別集計 ＋ 総計
        const roleData = [];
        let totIn = 0, totOut = 0;
        for (const [role, s] of [['L0', stats.llm?.L0], ['L1-1', stats.llm?.L1c], ['L1-2', stats.llm?.L1], ['L1-3', stats.llm?.L1_3], ['L2-1', stats.llm?.L2_1], ['L2-2', stats.llm?.L2_2], ['L3', stats.llm?.L3]]) {
          if (!s || !s.calls) continue;
          roleData.push({ role, ...s });
          totIn += s.inTok; totOut += s.outTok;
        }
        const byModel = new Map(); // モデル別内訳（同一モデルの複数ロールを合算）
        for (const r of roleData) {
          const key = shortModel(r.model) || '?';
          const m = byModel.get(key) || { inTok: 0, outTok: 0, calls: 0, cacheRead: 0, cacheWrite: 0 };
          m.inTok += r.inTok; m.outTok += r.outTok; m.calls += r.calls;
          m.cacheRead += (r.cacheRead || 0); m.cacheWrite += (r.cacheWrite || 0);
          byModel.set(key, m);
        }
        // Mapbox 製品別リクエスト（フルネーム。カウンタは run()/絞り込み開始でリセット済み＝この操作ぶん）
        const mcp = self.mapboxMCP || {};
        const mbRows = [
          ['Search Box API',   mcp._sbRequests  ?? 0],
          ['Tilequery API',    mcp._tqRequests  ?? 0],
          ['Isochrone API',    mcp._isoRequests ?? 0],
          ['Matrix API',       mcp._matrixRequests ?? 0],
          ['Static Images API', mcp._siRequests ?? 0],
        ];

        // ── DOM 構築：合計は常時表示、それ以下は <details>（クリックで展開）──
        // 処理ビューOFF時はこの吹き出し自体を出さない（会話モード向け・上限警告は別途常に出す）。
        if (!self._processingViewOff) {
        const container = document.getElementById('chatMessages');
        const wrapper = document.createElement('div');
        wrapper.className = 'message tool-status';
        self._appendAgentLabel(wrapper, 'proc');
        const bubble = document.createElement('div');
        bubble.className = 'message-bubble';

        // ローカル診断用プロキシ(local-proxy/)経由時のみ明示（OPENAI_API_PROXYがlocalhost指定の時）。
        // Lambda相当は未整備のため、このフォルダでは常にローカルプロキシ経由になる想定。
        const viaLocalProxy = /^https?:\/\/localhost/.test(CONFIG.OPENAI_API_PROXY || '');
        const proxyNote = viaLocalProxy ? (en ? ' (via local proxy)' : '（ローカルプロキシ経由）') : '';

        const totalLine = document.createElement('div');
        totalLine.textContent = (en ? `⏱ Total ${secs}s` : `⏱ 処理時間 合計 ${secs}s`) + proxyNote;
        bubble.appendChild(totalLine);

        const det = document.createElement('details');
        const sum = document.createElement('summary');
        sum.textContent = en ? '▸ Details (tokens / Mapbox usage)' : '▸ 詳細（消費トークン・Mapbox利用）';
        sum.style.cssText = 'cursor:pointer;opacity:.85;margin-top:4px;user-select:none';
        det.appendChild(sum);

        const lines = [];
        lines.push(en ? `— Tokens total ↑${fmt(totIn)} ↓${fmt(totOut)} —` : `── 消費トークン 合計 ↑${fmt(totIn)} ↓${fmt(totOut)} ──`);
        if (byModel.size) {
          for (const [model, m] of byModel) {
            const cache = (m.cacheRead || m.cacheWrite) ? ` 💾r${fmt(m.cacheRead)}/w${fmt(m.cacheWrite)}` : '';
            lines.push(`${model}: ↑${fmt(m.inTok)} ↓${fmt(m.outTok)}${cache} ・${m.calls}${en ? ' calls' : '回'}`);
          }
        } else {
          lines.push(en ? '(no LLM calls this step)' : '（この処理でLLM呼び出しなし）');
        }
        lines.push(en ? '— Mapbox API requests —' : '── 消費 Mapbox API（製品別）──');
        for (const [name, n] of mbRows) lines.push(`${name}: ${fmt(n)}`);

        if (self._debugMode) {
          if (roleData.length) {
            lines.push(en ? '— LLM by role (debug) —' : '── LLM ロール別（デバッグ）──');
            for (const r of roleData) {
              const cache = (r.cacheRead || r.cacheWrite) ? ` 💾r${fmt(r.cacheRead)}/w${fmt(r.cacheWrite)}` : '';
              lines.push(`${r.role}(${shortModel(r.model)}): ↑${fmt(r.inTok)} ↓${fmt(r.outTok)}${cache} ・${r.calls}${en ? ' calls' : '回'}・${(r.ms / 1000).toFixed(1)}s`);
            }
            // r.ms は各ロールでの「fetch開始〜レスポンス受信」のみ(llm-client.js _callClaude計測)＝
            // 純粋なLLM往復時間。並列呼び出し（L2-2のtarget/condition評価等）がある場合は
            // 単純合算だと重複が乗り実時間より大きくなり得るため「合算（並列時は重複あり）」と明示する。
            const llmMsSum = roleData.reduce((sum, r) => sum + (r.ms || 0), 0);
            const otherMs = Math.max(0, stats.ms - llmMsSum);
            lines.push(en
              ? `— LLM wait (sum, may overlap if parallel) ${(llmMsSum / 1000).toFixed(1)}s / other (JS/Mapbox etc.) ${(otherMs / 1000).toFixed(1)}s —`
              : `── LLM待ち時間（合算・並列時は重複あり）${(llmMsSum / 1000).toFixed(1)}s / その他(JS・Mapbox API等) ${(otherMs / 1000).toFixed(1)}s ──`);
          }
          // 区間ごとの時間＋発行TQ数（p.tq は累積なので前区間との差を取る＝その区間で叩いたTQ）。
          const phaseAgg = new Map(); // label → { ms, tq }
          let prevTq = 0;
          for (const p of (stats.phases || [])) {
            const dTq = Math.max(0, (p.tq ?? prevTq) - prevTq);
            prevTq = p.tq ?? prevTq;
            const cur = phaseAgg.get(p.l) || { ms: 0, tq: 0 };
            cur.ms += p.ms; cur.tq += dTq;
            phaseAgg.set(p.l, cur);
          }
          if (phaseAgg.size) {
            lines.push(en ? '— Phase breakdown (debug) —' : '── 処理内訳（デバッグ）──');
            // 子フェーズは親フェーズより先に完了する(=先にpushされる)ため、記録順そのままだと
            // 親ヘッダーの手前に「直前のフェーズの子」であるかのように紛れて見える。表示だけ、
            // トップレベル見出し(⓪①②③④)を先に出し、直後にその実の子（間に溜まっていた
            // 非見出し行）を並べる順に組み替える（計測データ自体は変更しない）。
            const fmtLine = ([l, v]) => `${l}: ${(v.ms / 1000).toFixed(2)}s${v.tq ? ` / TQ ${v.tq}` : ''}`;
            const isTopLevel = ([l]) => /^[⓪①②③④]/.test(l);
            let pendingChildren = [];
            for (const entry of phaseAgg) {
              if (isTopLevel(entry)) {
                lines.push(fmtLine(entry));
                pendingChildren.forEach(c => lines.push(fmtLine(c)));
                pendingChildren = [];
              } else {
                pendingChildren.push(entry);
              }
            }
            pendingChildren.forEach(c => lines.push(fmtLine(c)));
          }
        }

        const body = document.createElement('div');
        body.style.cssText = 'margin-top:4px;font-size:.9em;line-height:1.5;white-space:pre-wrap';
        body.innerHTML = lines.map(_esc).join('<br>');
        det.appendChild(body);
        bubble.appendChild(det);
        wrapper.appendChild(bubble);
        container.appendChild(wrapper);
        container.scrollTop = container.scrollHeight;
        self._pinCancelToBottom?.(); // addMessage 相当（キャンセル吹き出しを最下部維持）
        }

        // 上限到達の警告（TQ/SB/ISO）：どのAPIが上限で打ち切られたかを明示（処理ビューの状態に関わらず常に表示）
        const cap = self.mapboxMCP?._capHit;
        if (cap && (cap.tq || cap.sb || cap.iso)) {
          const L = LANG[self._lang], caps = [];
          if (cap.tq)  caps.push(L.capTQ(self.config.TQ_MAX_PER_QUERY ?? 2000));
          if (cap.sb)  caps.push(L.capSB(self.config.SB_MAX_PER_QUERY ?? 100));
          if (cap.iso) caps.push(L.capISO(self.config.ISO_MAX_PER_QUERY ?? 100));
          self.addMessage('error', `${L.capWarnHead}\n${caps.join('\n')}`);
        }
      },
    };
  }

  /**
   * Render the QueryEngine debug report into a readable text block.
   * Shows: parsed QuerySchema, per-element processing, query hit/exclude counts,
   * and evaluation partial-match breakdown.
   */
  _renderDebugReport(r) {
    const L = [];
    L.push(`🔧 デバッグ情報  (v${this.config.APP_VERSION || '?'})`);
    if (r.l0Intent) L.push(`・L0 intent: ${r.l0Intent}`);

    // ── QuerySchema ──
    if (r.schema) {
      const s = r.schema;
      const anchors = (s.proximity?.anchors || []).map(a => `${a.text}[${a.type}/${a.specificity}]`).join(', ');
      L.push('');
      L.push('【QuerySchema】');
      const _w = s.proximity?.within;
      const _within = (() => {
        if (!_w) return '(なし)';
        if (_w.level) return _w.level;
        const mn = _w.minMinutes, mx = _w.maxMinutes ?? _w.minutes, prof = _w.profile || 'walking';
        if (mn != null || mx != null) {
          if (mn != null && mx != null) return `${mn}〜${mx}分(${prof})`;   // ドーナツ（N分以上M分以内）
          if (mn != null) return `${mn}分以上(${prof})`;                     // 下限のみ
          return `${mx}分以内(${prof})`;                                     // 上限のみ
        }
        const met = _w.maxMeters ?? _w.meters;
        return met != null ? `${met}m` : '?';
      })();
      const _scope = s.proximity?.scope ? (s.proximity.scope.text || JSON.stringify(s.proximity.scope)) : '(なし)';
      L.push(`・proximity: ${anchors}  within=${_within}  scope=${_scope}${s.proximity?.bearing_filter ? ' 方角=' + s.proximity.bearing_filter : ''}`);
      L.push(`・target: ${s.target?.text}  intent=${s.target?.query_intent}`);
      (s.conditions || []).forEach(c => {
        const d = c.distance || {};
        L.push(`・condition: ${c.text ?? c.type} [${c.type}]  距離=${d.level}/${d.method}${d.minutes ? ' ' + d.minutes + '分' : ''}${d.profile ? ' ' + d.profile : ''}`);
      });
      if (s.droppedConditionTexts?.length) L.push(`・除外(上限超過): ${s.droppedConditionTexts.join('、')}`);
      if (s.unsupported_features?.length)  L.push(`・除外(非対応の特徴): ${s.unsupported_features.join('、')}`);
      if (s.confirmation) L.push(`・確認文: ${s.confirmation}`);
    }

    // ── 一次検索 ──
    if (r.proximity) {
      const p = r.proximity;
      L.push('');
      L.push('【一次検索: proximity解決】');
      L.push(`・アンカー: ${p.anchors.join(', ')}（解決点 ${p.pointCount}）`);
      L.push(`・target収集bbox: 約${p.targetBboxM}m / condition収集bbox: 約${p.condBboxM}m${p.bearing ? ' / 方角カット=' + p.bearing : ''}`);
    }

    // ── Step1 収集 ──
    if (r.target) {
      const t = r.target;
      const fmt = (arr) => (arr || []).map(i => typeof i === 'string' ? i : `${i.name}${i.cls ? '[' + i.cls + ']' : ''}${i.distance != null ? ' ' + i.distance + 'm' : ''}`);
      L.push('');
      L.push('【Step1: target収集＋L2意図チェック】');
      L.push(`・意図: ${t.intent}`);
      if (t.queries?.length) L.push(`・検索語(QE展開): [${t.queries.join(', ')}]${t.queries.length === 1 ? ' ← 未展開' : ''}`);
      if (t.sbCount != null || t.tqCount != null) {
        L.push(`・API内訳: Search Box ${t.sbCount ?? 0}件 / Tilequery採用 ${t.tqCount ?? 0}件 / Tilequery除外 ${t.tqDroppedCount ?? 0}件${t.wantClasses ? '（カテゴリclass=' + t.wantClasses.join(',') + '）' : ''}`);
      }
      // Raw fetched lists (before L2), so recall gaps are visible.
      if (t.sbItems?.length)   L.push(`　▸ Search Box取得(${t.sbItems.length}): ${fmt(t.sbItems).join('、')}`);
      if (t.tqItems?.length)   L.push(`　▸ Tilequery採用(${t.tqItems.length}): ${fmt(t.tqItems).join('、')}`);
      if (t.tqDropped?.length) L.push(`　▸ Tilequery除外(名前/class不一致 ${t.tqDropped.length}): ${fmt(t.tqDropped).join('、')}`);
      L.push(`・取得 ${t.raw}件 → L2で不一致 ${t.excluded}件 除外 → 残 ${t.kept}件`);
      if (t.excludedNames?.length) L.push(`　L2除外: ${t.excludedNames.slice(0, 20).join('、')}${t.excluded > 20 ? ' …' : ''}`);
      if (t.keptNames?.length)     L.push(`　残候補: ${t.keptNames.join('、')}`);
    }
    if (r.conditions?.length) {
      L.push('');
      L.push('【Step1: condition収集】');
      r.conditions.forEach(c => {
        L.push(`・${c.label} [${c.type}/${c.level}]: ${c.found}件`);
      });
    }

    // ── L2-1 categoryフィルタ（通常クエリの種別ノイズ除去） ──
    if (r.categoryFilter?.length) {
      L.push('');
      L.push('【L2-1: categoryフィルタ】');
      r.categoryFilter.forEach(g => {
        const rm = [...(g.removePoi || []), ...(g.removeClass || [])];
        const rmTxt = rm.length ? `除外カテゴリ: ${rm.join('・')}` : '除外なし';
        L.push(`・${g.label}: ${g.before}→${g.after}件 (${rmTxt})`);
      });
    }

    // ── Step2 評価（スコア・ティア） ──
    if (r.evaluation) {
      const e = r.evaluation;
      const icon = t => ({ full1:'🥇', full2:'🥈', full3:'🥉', full:'🟢', partial:'🔸', none:'⚪' }[t] || '🟢');
      L.push('');
      L.push('【Step2: 距離評価（スコア/ティア）】');
      L.push(`・全一致 ${e.full.length}件 / 部分一致 ${e.partial.length}件 / 参考 ${e.noneCount}件`);
      const flr = f => f.floors != null ? ` 🏢${f.floors}階` : '';
      e.full.slice(0, 20).forEach(f => L.push(`　${icon(f.tier)} ${f.name}  [${f.rel || '-'}] score=${f.score}${flr(f)} ← [${f.labels.join(', ')}]`));
      e.partial.slice(0, 12).forEach(p => L.push(`　${icon(p.tier)} ${p.name} (${p.hit}/${p.total}) [${p.rel || '-'}] score=${p.score}${flr(p)} ← [${p.labels.join(', ')}]`));
    }

    // ── 絶対条件フィルタで除外された候補（過剰除外の検知用）──
    if (r.excludedByHardFilter?.length) {
      L.push('');
      L.push(`【絶対条件フィルタで除外 ${r.excludedByHardFilter.length}件】`);
      r.excludedByHardFilter.slice(0, 20).forEach(x => L.push(`　✖ ${x.name}：${x.reason}`));
    }

    return L.join('\n');
  }

  /**
   * Show 3 feedback buttons after results:
   *   done     — 終了する
   *   narrow   — 更に絞り込む（今の候補プールの中だけで絞る）
   *   research — 〈proximity〉周辺で探し直す（条件を足して再検索）
   */
  _showFeedbackButtons(onAction, proximityLabel, opts = {}) {
    const px = (proximityLabel || '').trim();
    let buttons = this._lang === 'en'
      ? [
          { label: '✅ Finish',            value: 'done' },
          { label: '🔍 Narrow down',       value: 'narrow' },
          { label: px ? `🔄 Search again around ${px}` : '🔄 Search again with more info', value: 'research' },
        ]
      : [
          { label: '✅ 終了する',           value: 'done' },
          { label: '🔍 更に絞り込む',        value: 'narrow' },
          { label: px ? `🔄 ${px}周辺で探し直す` : '🔄 条件を足して探し直す', value: 'research' },
        ];
    // 候補が1件以下なら「更に絞り込む」は無意味（絞る対象が無い）ので隠す。
    if (opts.canNarrow === false) buttons = buttons.filter(b => b.value !== 'narrow');

    // Keep the resolver so _resetChat can cancel a pending feedback wait — otherwise
    // clearing chat while awaiting feedback leaves run() hung (input stays disabled).
    this._feedbackResolve = onAction;

    // 会話モード（処理ビューOFF）: ボタンパネル（処理エージェント）を出さず、L0の発話として
    // 番号付きの選択肢を提示する（design.md §4「フィードバック」行）。回答経路は詳細モードと
    // 同じ決定性契約——番号はJSが直接マップ、それ以外の自由文はquery-engine.js側の
    // classifyFeedbackへ渡す。変わるのは見せ方（ボタン→テキスト）だけ。
    if (this._processingViewOff) {
      const lines = buttons.map((b, i) => `${i + 1}. ${b.label}`).join('\n');
      this.addMessage('l0', `${LANG[this._lang].feedbackPrompt}\n${lines}`);
      this._pendingInputResolver = (text) => {
        // text==null は停止/クリア時の _resolvePendingWaits シグナル。ここでは何もしない
        // （直後に _feedbackResolve(null) が呼ばれ、そちらが待ちの終了を処理する）。
        if (text == null) return;
        const idx = this._parseChoiceSelection(text, buttons.length);
        this._feedbackResolve = null;
        this._pendingInputResolver = null;
        onAction(idx != null ? buttons[idx].value : { freeText: text });
      };
      const mainInput = document.getElementById('chatInput');
      if (mainInput) { mainInput.disabled = false; mainInput.focus(); }
      return;
    }

    // 詳細モード（既定）: 従来のボタンパネル。
    // 候補パネルと同じ意匠の枠を持たせる（.feedback-panel）＝処理エージェント系パネルの共通言語。
    // .message ラッパーで包んで話者ラベル(処理エージェント)を表示できるようにする。
    const wrapper = document.createElement('div');
    wrapper.className = 'message feedback-request';
    const container = document.createElement('div');
    container.className = 'feedback-panel';
    wrapper.appendChild(container);
    this._appendAgentLabel(wrapper, 'proc');

    // fromClick=trueの時だけここでuserバブルを出す（番号入力は _handleSend が既に表示済み）。
    const finalize = (label, value, fromClick) => {
      wrapper.remove();
      this._feedbackResolve = null;
      this._pendingInputResolver = null;
      if (fromClick) this.addMessage('user', label);
      onAction(value);
    };
    buttons.forEach(({ label, value }, i) => {
      const btn = document.createElement('button');
      btn.textContent = `${i + 1}. ${label}`;
      btn.className   = 'choice-btn';
      btn.onclick = () => finalize(label, value, true);
      container.appendChild(btn);
    });

    const chatMessages = document.getElementById('chatMessages');
    if (chatMessages) { chatMessages.appendChild(wrapper); chatMessages.scrollTop = chatMessages.scrollHeight; }

    // 本体入力欄からの番号入力にも対応（ボタンは残したまま・番号は決定的なJS処理）。番号に一致
    // しない自由文はquery-engine.js側のclassifyFeedbackがdone/narrow/researchへ振り分ける。
    const handleTyped = (text) => {
      // text==null は停止/クリア時の _resolvePendingWaits シグナル。ここでは何もしない
      // （直後に _feedbackResolve(null) が呼ばれ、そちらが待ちの終了を処理する）。
      if (text == null) return;
      const idx = this._parseChoiceSelection(text, buttons.length);
      if (idx != null) { finalize(buttons[idx].label, buttons[idx].value, false); return; }
      finalize(text, { freeText: text }, false);
    };
    this._pendingInputResolver = handleTyped;
    const mainInput = document.getElementById('chatInput');
    if (mainInput) { mainInput.disabled = false; mainInput.focus(); }
  }

  /**
   * Debug step panel: shows the stage summary + a "▶ 次へ" button and waits.
   * Tagged with data-step so map elements can highlight it on click.
   */
  _showStepPanel(stepId, label, lines, onNext) {
    this._hideTypingIndicator();
    const container = document.getElementById('chatMessages');
    const wrapper = document.createElement('div');
    wrapper.className = 'message debug-step';
    wrapper.dataset.step = stepId;
    wrapper.style.cursor = 'pointer';
    wrapper.title = this._lang === 'en'
      ? 'Click to show only this step on the map (click again to restore)'
      : 'クリックでこのステップの地図要素だけ表示（再クリックで元に戻す）';
    const body = (lines || []).map(l => _esc(l)).join('<br>');
    // ステップ名は話者ラベルの位置ではなく吹き出し本文の先頭行に（情報を失わない）。
    // 話者ラベル(処理エージェント)は _appendAgentLabel で別途付与する。
    wrapper.innerHTML =
      `<div class="message-bubble"><div class="step-label">🪜 ${_esc(label)}</div>${body}<div style="margin-top:8px">` +
      `<button class="choice-btn step-next-btn">▶ 次へ</button></div></div>`;
    this._appendAgentLabel(wrapper, 'proc');
    // Click the panel body (not the ▶次へ button) → isolate this step's map elements.
    wrapper.addEventListener('click', (e) => {
      if (e.target.closest('.step-next-btn')) return;
      this._isolateStep(stepId);
    });
    container.appendChild(wrapper);
    container.scrollTop = container.scrollHeight;
    this._pinCancelToBottom(); // ステップ吹き出しの下にキャンセルを維持
    // Make the pause obvious: the "thinking" spinner would otherwise keep
    // spinning and look like a hang while we wait for the click.
    this._updateThinking(this._lang === 'ja'
      ? '⏸ ステップ待機中 — チャットの「▶ 次へ」で継続'
      : '⏸ Paused — click "▶ Next" in the chat to continue');
    const btn = wrapper.querySelector('.step-next-btn');
    // Register so toggling debug off (or reset) can release a pending step.
    const done = () => {
      if (this._debugStepResolve !== done) return; // already released
      this._debugStepResolve = null;
      btn.disabled = true;
      btn.textContent = '✓';
      this._updateThinking(this._lang === 'ja' ? '処理中…' : 'Processing…');
      onNext();
    };
    this._debugStepResolve = done;
    btn.addEventListener('click', done);
  }

  /**
   * Debug: clicking a step panel shows ONLY that step's map elements (exclusive),
   * clicking the same panel again (or a step with no map layers) restores the default
   * (all elements visible). Layers are grouped by step; tier markers count as the
   * Step2 (evaluation) result.
   */
  _isolateStep(stepId) {
    const GROUPS = {
      'step-proximity': ['dbg-proximity-c', 'dbg-bboxes-l', 'dbg-bbox-labels-sym'],
      'step-collect':   ['dbg-narrow-l', 'dbg-narrow-labels-sym', 'dbg-grid-fill', 'dbg-grid-line', 'dbg-grid-pts-c', 'dbg-grid-skip-fill', 'dbg-grid-skip-line', 'dbg-search-hits-c', 'dbg-search-hits-l', 'dbg-tq-hits-c', 'dbg-tq-hits-l', 'dbg-clusters-ring', 'dbg-clusters-label'],
      'step-eval':      ['dbg-eval-polys-fill', 'dbg-eval-polys-line', 'dbg-route-buf-f', 'dbg-route-line-l', 'dbg-route-labels-sym'],
    };
    const ALL = Object.values(GROUPS).flat();
    const isolating = this._isolatedStep !== stepId && !!GROUPS[stepId];
    this._isolatedStep = isolating ? stepId : null;

    const setVis = (lid, on) => { try { if (this.map.getLayer(lid)) this.map.setLayoutProperty(lid, 'visibility', on ? 'visible' : 'none'); } catch (_) {} };
    for (const lid of ALL) setVis(lid, !isolating || GROUPS[stepId].includes(lid));

    // Tier markers = the evaluated candidates → shown by default and on Step2 (eval).
    const showMarkers = !isolating || stepId === 'step-eval';
    this.candidateMarkers.forEach(m => { try { m.getElement().style.display = showMarkers ? '' : 'none'; } catch (_) {} });

    document.querySelectorAll('.debug-step').forEach(el =>
      el.classList.toggle('step-isolated', isolating && el.dataset.step === stepId));
  }

  /** Rebuild the map legend: proximity / target / each condition (color) / reach area. */
  _rebuildLegend() {
    const el = document.getElementById('mapLegend');
    if (!el) return;
    const en = this._lang === 'en';
    const row = (color, text, extra = '') =>
      `<div class="legend-row"><span class="legend-dot" style="background:${color};${extra}"></span>${_esc(text)}</div>`;
    const rows = [
      row('#f97316', en ? 'proximity / search area' : 'proximity / 検索範囲'),
      ...(this._debugMode ? [
        `<div class="legend-row"><span class="legend-dot legend-circle-only" style="border-color:#34d399"></span>${_esc(en ? 'Tilequery grid' : 'Tilequeryグリッド')}</div>`,
      ] : []),
      ...(this._debugMode && this._dbg?.gridSkip?.features?.length ? [
        `<div class="legend-row"><span class="legend-dot legend-circle-only" style="border-color:#fb7185;border-style:dashed"></span>${_esc(en ? 'grid skipped (hole)' : 'グリッドskip(穴)')}</div>`,
      ] : []),
      ...(this._debugMode && this._dbg?.narrowBbox?.features?.length ? [
        `<div class="legend-row"><span class="legend-dot" style="background:#f43f5e"></span>${_esc(en ? 'narrowed area (overflow)' : '絞込エリア(多すぎ)')}</div>`,
      ] : []),
      row('#06b6d4', en ? 'target candidates' : 'target候補'),
      ...(this._condLegend || []).map(c => row(c.color, `${en ? 'condition' : '条件'}: ${c.label}`)),
      row('#8b5cf6', en ? 'reach area (eval)' : '評価範囲(到達圏)'),
    ];
    el.innerHTML = rows.join('');
    el.style.display = 'block';
  }

  /** Highlight the chat step message a clicked map element belongs to. */
  _highlightStep(stepId) {
    if (!stepId) return;
    document.querySelectorAll('.step-highlight').forEach(el => el.classList.remove('step-highlight'));
    const el = document.querySelector(`[data-step="${stepId}"]`);
    if (el) {
      el.classList.add('step-highlight');
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }

  // ─────────────────────────────────────────────────────────────
  // Map init
  // ─────────────────────────────────────────────────────────────

  async _ensureMap() {
    if (this.map) return; // 生成済み（遅延生成・冪等）
    mapboxgl.accessToken = this.config.MAPBOX_ACCESS_TOKEN;

    this.map = new mapboxgl.Map({
      container:          'map',
      style:              this.config.MAP_STYLE,
      center:             this.config.DEFAULT_MAP_CENTER,
      zoom:               this.config.DEFAULT_MAP_ZOOM,
      language:           this._lang,
      attributionControl: false,
    });

    // top-right（検索ボックス）／bottom-right（Attribution・thinking-float）どちらの隅とも
    // 重ならないよう、Mapbox純正の四隅コントロール枠には乗せず、.map-panel(position:relative)
    // 直下へ付け替えて右端・垂直方向中央にCSSで固定配置する。
    const navControl = new mapboxgl.NavigationControl({ visualizePitch: false });
    this.map.addControl(navControl, 'top-right'); // 一旦追加してDOM生成させるだけ（位置は直後に上書き）
    const navEl = navControl._container;
    if (navEl) {
      navEl.classList.add('nav-ctrl-mid-right');
      document.querySelector('.map-panel')?.appendChild(navEl);
    }
    this.map.addControl(new mapboxgl.AttributionControl({ compact: true }), 'bottom-right');

    return new Promise(resolve => this.map.on('load', () => {
      document.getElementById('mapStatus').textContent = '地図の準備ができました';
      this._initDebugLayers();
      resolve();
    }));
  }

  // ─────────────────────────────────────────────────────────────
  // UI events
  // ─────────────────────────────────────────────────────────────

  _setupEventListeners() {
    const input   = document.getElementById('chatInput');
    const sendBtn = document.getElementById('sendBtn');

    sendBtn.addEventListener('click', () => this._onSendOrStop());

    // Double-Enter to send: first Enter = newline, second Enter on empty line = send
    input.addEventListener('keydown', e => {
      if (e.key === 'Enter' && !e.shiftKey) {
        const val = input.value;
        if (val.endsWith('\n') && val.trim() !== '') {
          e.preventDefault();
          this._handleSend();
        }
        // Otherwise let the browser insert the newline naturally
      }
    });

    // Auto-resize textarea ＋ 入力中の「・・・」アニメ（アシスタント側とお揃いのモチーフ）
    input.addEventListener('input', () => {
      input.style.height = 'auto';
      input.style.height = Math.min(input.scrollHeight, 120) + 'px';
      if (input.value.trim()) this._showUserTyping(); else this._hideUserTyping();
    });
    input.addEventListener('blur', () => this._hideUserTyping());

    // 検索ボックス（L0無し・L1-2直行）。対話パネルとは排他（_setInputLockで相互に無効化）。
    // 送信はEnter×2（誤爆防止・本体入力欄と同じ作法）またはボタンクリックのみ。
    const sbInput = document.getElementById('searchboxInput');
    const sbBtn   = document.getElementById('searchboxBtn');
    sbBtn?.addEventListener('click', () => this._handleSearchBoxSend());
    sbInput?.addEventListener('keydown', e => {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      if (this._sbEnterArmed) {
        this._sbEnterArmed = false;
        sbInput.classList.remove('armed');
        this._handleSearchBoxSend();
      } else if (sbInput.value.trim()) {
        this._sbEnterArmed = true;
        sbInput.classList.add('armed'); // もう一度Enterで送信、の視覚合図
      }
    });
    sbInput?.addEventListener('input', () => {
      this._sbEnterArmed = false;
      sbInput.classList.remove('armed');
    });

    document.getElementById('clearChatBtn').addEventListener('click', () => this._resetChat());

    document.getElementById('settingsLangBtn')?.addEventListener('click', () => this._toggleLanguage());

    // Thinking float widget toggle
    const toggleLog = () => {
      const log  = document.getElementById('thinkingLog');
      const btn  = document.getElementById('thinkingToggleBtn');
      const open = log.style.display === 'none';
      log.style.display  = open ? 'block' : 'none';
      btn.textContent    = open ? '▼' : '▲';
    };
    document.getElementById('thinkingBadge')?.addEventListener('click', toggleLog);
    document.getElementById('thinkingCollapseBtn')?.addEventListener('click', toggleLog);

    document.getElementById('debugToggleBtn').addEventListener('click', () => {
      this._debugMode = !this._debugMode;
      const btn = document.getElementById('debugToggleBtn');
      btn.textContent = this._debugMode ? LANG[this._lang].debugOn : LANG[this._lang].debugOff;
      btn.classList.toggle('active', this._debugMode);
      // If turning off mid-pause, resume immediately
      if (!this._debugMode && this._debugStepResolve) {
        this._debugStepResolve();
        this._debugStepResolve = null;
      }
    });

    // 地図表示 ON/OFF（OFFで対話パネルを中央表示＝スマホ風）。設定は localStorage に永続化。
    document.getElementById('mapToggleBtn')?.addEventListener('click', () => this._toggleMap());
    this._setMapOff(this._mapOff); // 起動時のDOM反映（bool は initialize() で確定済み）

    // 処理ビュー ON/OFF（OFFでtool-status/proc-note吹き出しを隠す）。設定は localStorage に永続化。
    document.getElementById('processingViewToggleBtn')?.addEventListener('click', () => this._toggleProcessingView());
    this._setProcessingViewOff(this._processingViewOff); // 起動時のDOM反映（bool は initialize() で確定済み）

    document.getElementById('voiceToggleBtn')?.addEventListener('click', () => this._toggleVoice());
    this._setVoiceOn(this._voiceOn); // 起動時のDOM反映（bool は initialize() で確定済み）

    // 音声対話モード（GPT Realtime）。既定OFF・永続化はしない（セッション単位、毎回マイク許可から）。
    document.getElementById('voiceModeBtn')?.addEventListener('click', () => this._toggleVoiceMode());
    document.getElementById('voiceRestartBtn')?.addEventListener('click', () => this._restartVoiceConversation());

    // Example chips
    document.querySelectorAll('.example-chip').forEach(btn => {
      btn.addEventListener('click', () => {
        // Pick the current-language query directly from data-q-ja/en (robust — no reliance
        // on data-q being pre-populated, which was inserting "null" on click).
        input.value = (this._lang === 'en' ? btn.dataset.qEn : btn.dataset.qJa)
          || btn.dataset.qJa || btn.dataset.q || '';
        input.style.height = 'auto';
        input.style.height = Math.min(input.scrollHeight, 120) + 'px';
        input.focus();
      });
    });
  }

  async _handleSend() {
    const input = document.getElementById('chatInput');
    const text  = input.value.trim();
    if (!text) return;
    // 保留中の自由入力待ち（refine/絞り込み/確認の回答）があれば、本体入力をそこへ流す（入力欄統合）。
    // これにより追加条件などが専用textareaでなく本体の入力欄で完結する。
    if (this._pendingInputResolver) {
      const resolve = this._pendingInputResolver;
      this._pendingInputResolver = null;
      input.value = '';
      input.disabled = true;      // 回答後は処理が再開する＝入力を一旦閉じる（次の質問で再開放）
      this._hideUserTyping();
      this.addMessage('user', text);
      resolve(text);
      return;
    }
    // アクティブ処理中（保留パネル無し＝上のif分岐に入らなかった）に何か打たれた＝
    // 「今の処理はやめて、これをやって」という意図とみなし、キャンセルしてから新規送信として
    // 続行する（無言で入力を捨てない）。_uiGen世代ガードにより古い実行の後始末が新しい実行の
    // 状態を壊さない。
    if (this._querying) this._cancelQuery();
    const examples = document.getElementById('examplesArea'); // Hide examples on first send
    if (examples) examples.style.display = 'none';
    input.value = '';
    this._hideUserTyping();
    this.addMessage('user', text);
    await this._execQuery(text);
  }

  /** クエリ実行の共通ルーチン（送信・リトライで共有）。キャンセル/エラー(リトライ)を扱う。 */
  async _execQuery(text) {
    if (this._querying) return; // 多重発火ガード（click+Enter同時/連打での二重起動を防ぐ・同期的に確保）
    this._querying = true;
    // 世代ガード（query-engine.js の _runGen/_aborted(gen) と同じ考え方）。
    // 「キャンセル→即座に新規クエリ開始」を安全にするため：古い実行の finally が非同期に
    // 巻き戻ってきた時、既に新しい実行が始まっていたら後始末をしない（新しい実行の状態を
    // 誤って上書きしないようにする）。
    const gen = (this._uiGen = (this._uiGen || 0) + 1);
    const input   = document.getElementById('chatInput');
    this._lastQuery = text;
    this._cancelled = false;
    input.disabled   = true;
    this._setSearchBoxDisabled(true); // 対話パネル処理中は検索ボックスを排他ロック
    this._setProcessing(true); // 送信ボタンを停止(■)モードに
    this._advanceMapGen();
    this._showThinking(LANG[this._lang].connecting);
    this._showTypingIndicator();

    try {
      await this.processUserMessage(text);
    } catch (err) {
      if (!this._cancelled && gen === this._uiGen) this._showErrorWithRetry(err, text);
    } finally {
      if (gen === this._uiGen) { // 自分より新しい実行が始まっていなければ後始末
        this._querying = false; // ロック解除
        this._hideThinking();
        this._hideTypingIndicator();
        this._setProcessing(false); // 送信ボタンを送信(➤)へ戻す
        input.disabled   = false;
        this._setSearchBoxDisabled(false);
        input.focus();
      }
    }
  }

  /**
   * 音声モード（GPT Realtime）のsearch_locationツールから呼ばれる検索実行ルーチン。
   * 検索ボックスモード(_execSearchBoxQuery)と同様にL0をスキップしてL1以降へ直行するが、
   * 中間確認(showChoices/showHintInput)は自動フォールバックする点が異なる（上のUICallbacks参照）。
   * 戻り値は onResultsComputed で捕捉した {status, count, candidate_names}（Realtimeへの戻り値）。
   * @param {string} queryText - Realtimeが会話全体を踏まえて要約した自己完結的な検索文
   * @returns {Promise<{status:string, count:number, candidate_names:string[]}>}
   */
  async _execVoiceQuery(queryText) {
    if (this._querying) {
      return { status: 'none', count: 0, candidate_names: [] }; // 多重発火ガード（テキスト送信中は受け付けない）
    }
    this._querying = true;
    this._voiceMode = true;
    this._pendingVoiceResult = null;
    const gen = (this._uiGen = (this._uiGen || 0) + 1);
    this._lastQuery = queryText;
    this._cancelled = false;
    // テキスト入力欄の無効化は音声モードON/OFF（_setVoiceConvoStatus）が会話全体の間ずっと
    // 担当済みなので、ここでは触らない（検索のたびに解除してしまうと合間でテキスト入力が
    // 復活してしまうバグになる）。
    this._advanceMapGen();

    try {
      await this.processUserMessage(queryText, { skipL0: true });
    } catch (err) {
      this._pendingVoiceResult = { status: 'none', count: 0, candidate_names: [] };
      if (this._debugMode) console.error('[voice] search failed:', err);
    } finally {
      if (gen === this._uiGen) {
        this._querying = false;
        this._voiceMode = false;
      }
    }
    return this._pendingVoiceResult || { status: 'none', count: 0, candidate_names: [] };
  }

  /** 検索ボックス（対話パネルを介さずL1-2へ直行）の送信。対話パネルと排他（同時使用不可）。 */
  async _handleSearchBoxSend() {
    const input = document.getElementById('searchboxInput');
    const text = (input?.value || '').trim();
    if (!text || this._querying) return; // 対話パネル側が処理中なら無視（入力欄も無効化済みだが二重ガード）
    const examples = document.getElementById('examplesArea'); // 入力例チップは検索ボックス実行時も隠す
    if (examples) examples.style.display = 'none';
    input.value = '';
    await this._execSearchBoxQuery(text);
  }

  /** 検索ボックス専用のクエリ実行ルーチン（_execQueryのL0無し版）。結果は候補パネルのみに出す。 */
  async _execSearchBoxQuery(text) {
    if (this._querying) return;
    this._querying = true;
    this._searchBoxMode = true;
    const gen = (this._uiGen = (this._uiGen || 0) + 1);
    this._lastQuery = text;
    this._cancelled = false;
    this._setChatInputDisabled(true); // 対話パネル側を排他ロック
    const sbBtn = document.getElementById('searchboxBtn');
    if (sbBtn) sbBtn.disabled = true;
    this._advanceMapGen();
    this._searchBoxShowStatus(this._lang === 'en' ? 'Searching…' : '検索中…');

    try {
      await this.processUserMessage(text, { skipL0: true });
    } catch (err) {
      if (!this._cancelled && gen === this._uiGen) {
        this._searchBoxShowStatus(String(err?.message || err));
      }
    } finally {
      if (gen === this._uiGen) {
        this._querying = false;
        this._searchBoxMode = false;
        this._setChatInputDisabled(false);
        if (sbBtn) sbBtn.disabled = false;
        const sbIn = document.getElementById('searchboxInput');
        sbIn?.focus();
      }
    }
  }

  /** 対話パネルの入力欄＋送信ボタンをロック/アンロック（検索ボックス実行中の排他用）。 */
  _setChatInputDisabled(disabled) {
    const input = document.getElementById('chatInput');
    const sendBtn = document.getElementById('sendBtn');
    if (input) input.disabled = disabled;
    if (sendBtn) sendBtn.disabled = disabled;
  }

  /** 検索ボックスの入力欄＋ボタンをロック/アンロック（対話パネル実行中の排他用）。 */
  _setSearchBoxDisabled(disabled) {
    const sbIn  = document.getElementById('searchboxInput');
    const sbBtn = document.getElementById('searchboxBtn');
    if (sbIn)  sbIn.disabled  = disabled;
    if (sbBtn) sbBtn.disabled = disabled;
  }

  /** 検索ボックス直下のミニパネルを隠す（結果が候補パネルに出た等、もう用が無い時）。 */
  _searchBoxHide() {
    const panel = document.getElementById('searchboxPanel');
    if (!panel) return;
    panel.style.display = 'none';
    panel.innerHTML = '';
  }

  /** 検索ボックス直下のミニパネルに短いステータス文言を表示する（対話パネルには一切書かない）。 */
  _searchBoxShowStatus(text) {
    const panel = document.getElementById('searchboxPanel');
    if (!panel) return;
    panel.style.display = 'flex';
    panel.innerHTML = `<div class="searchbox-panel-msg">${_esc(text || '')}</div>`;
  }

  /** 検索ボックスモードでの選択肢提示（同名地名の絞り込み等）。ミニパネルにボタンを並べる。 */
  _searchBoxShowChoices(question, choices) {
    return new Promise(resolve => {
      const panel = document.getElementById('searchboxPanel');
      if (!panel) { resolve(choices[0]); return; }
      panel.style.display = 'flex';
      panel.innerHTML = `
        <div class="searchbox-panel-msg">${_esc(question)}</div>
        <div class="searchbox-panel-choices">
          ${choices.map((c, i) => `<button class="choice-btn" data-i="${i}">${i + 1}. ${_esc(c)}</button>`).join('')}
        </div>
      `;
      panel.querySelectorAll('.searchbox-panel-choices .choice-btn').forEach(btn => {
        btn.addEventListener('click', () => {
          const i = +btn.dataset.i;
          panel.style.display = 'none';
          panel.innerHTML = '';
          resolve(choices[i]);
        });
      });
    });
  }

  /** 検索ボックスモードでの追加ヒント入力（場所/対象が特定できない場合等）。ミニパネルに
   *  テキスト欄（＋あれば提案ボタン）を出す。対話パネルの入力欄は使わない（排他を維持）。 */
  _searchBoxShowHintInput(prompt, suggestions) {
    return new Promise(resolve => {
      const panel = document.getElementById('searchboxPanel');
      if (!panel) { resolve(null); return; }
      const sugList = Array.isArray(suggestions) ? suggestions.filter(s => s && s.text) : [];
      const en = this._lang === 'en';
      panel.style.display = 'flex';
      panel.innerHTML = `
        <div class="searchbox-panel-msg">${_esc(prompt)}</div>
        ${sugList.length ? `<div class="searchbox-panel-choices">${sugList.map((s, i) => `<button class="choice-btn" data-i="${i}">${i + 1}. ${_esc(s.text)}</button>`).join('')}</div>` : ''}
        <div class="searchbox-panel-input-row">
          <input type="text" id="searchboxHintInput" placeholder="${en ? 'Type an answer…' : '回答を入力…'}">
          <button class="control-btn" id="searchboxHintSend">➤</button>
        </div>
      `;
      const settle = (value) => { panel.style.display = 'none'; panel.innerHTML = ''; resolve(value); };
      if (sugList.length) {
        panel.querySelectorAll('.searchbox-panel-choices .choice-btn').forEach(btn => {
          btn.addEventListener('click', () => settle(sugList[+btn.dataset.i]));
        });
      }
      const hintInput = panel.querySelector('#searchboxHintInput');
      const send = () => { const v = (hintInput.value || '').trim(); settle(v || null); };
      panel.querySelector('#searchboxHintSend').addEventListener('click', send);
      hintInput.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); send(); } });
      hintInput.focus();
    });
  }

  // 旧・別枠キャンセル吹き出しは廃止。停止は送信ボタン(■)に集約（_setProcessing）。
  // 既存の呼び出し箇所（choices/hint/feedback/候補パネル表示の前後）は「今キャンセル可能な
  // バックグラウンド処理があるか」を正確な境界で示しており、そのまま送信⇄■の切替に流用する。
  _showCancelBtn() { this._setProcessing(true); }  // 処理再開＝■
  _hideCancelBtn() { this._setProcessing(false); } // ユーザー操作待ち（ボタン/候補閲覧）＝キャンセル不要→➤
  _pinCancelToBottom() {} // 旧・別枠吹き出しの位置維持用。送信ボタンは固定位置なので不要。

  /** 送信ボタンを送信(➤)/停止(■)モードに切替。処理中は停止ボタンとして機能する。 */
  _setProcessing(on) {
    const sendBtn = document.getElementById('sendBtn');
    if (!sendBtn) return;
    if (this._searchBoxMode) return; // 検索ボックス実行中は対話パネル排他ロックを崩さない
    sendBtn.disabled = false; // 送信・停止のどちらでもクリック可
    if (on) {
      sendBtn.classList.add('stop');
      sendBtn.textContent = '■';
      sendBtn.title = this._lang === 'en' ? 'Stop' : '停止';
    } else {
      sendBtn.classList.remove('stop');
      sendBtn.textContent = '➤';
      sendBtn.title = this._lang === 'en' ? 'Send' : '送信';
    }
  }

  /** 送信ボタンのクリック：停止(■)モードならキャンセル、そうでなければ送信。 */
  _onSendOrStop() {
    const sendBtn = document.getElementById('sendBtn');
    if (sendBtn && sendBtn.classList.contains('stop')) this._cancelQuery();
    else this._handleSend();
  }

  /** 保留中のユーザー入力待ち（選択/自由入力/フィードバック/デバッグ一時停止）をすべて解決して解放。
   *  停止(■)は処理中いつでも押せる＝確認待ち中に停止された時、宙に浮いた await で run() がハングするのを防ぐ。 */
  _resolvePendingWaits(value = null) {
    for (const key of ['_pendingInputResolver', '_choiceResolve', '_feedbackResolve', '_debugStepResolve']) {
      const r = this[key];
      if (r) { this[key] = null; try { r(value); } catch (_) {} }
    }
  }

  /** 番号選択（choice/feedback/提案ボタン共通）：全角数字を半角化し 1..max の整数なら0始まりの
   *  indexを返す。それ以外（自由文・範囲外）は null（＝数字選択ではない）。JSの決定的な処理のみ。 */
  _parseChoiceNumber(text, max) {
    const half = (text || '').trim().replace(/[０-９]/g, d => String.fromCharCode(d.charCodeAt(0) - 0xFEE0));
    if (!/^\d+$/.test(half)) return null;
    const n = parseInt(half, 10);
    return (n >= 1 && n <= max) ? n - 1 : null;
  }

  /** 曖昧な序数表現（最初/真ん中/最後 等）を固定語彙で拾う。意味解釈ではなく辞書引きなので
   *  決定的（LLM不使用）。部分一致でOK（「最初のでお願い」等の言い回しも拾う）。 */
  _parseChoiceOrdinal(text, max) {
    const t = (text || '').trim().toLowerCase();
    if (!t || max < 1) return null;
    const FIRST = ['最初', '一番上', '一番目', '先頭', 'いちばん上', 'はじめ', 'first', 'top'];
    const LAST  = ['最後', '一番下', '一番したの', 'いちばん下', 'last', 'bottom'];
    const MID   = ['真ん中', 'まんなか', '中間', 'middle'];
    if (FIRST.some(w => t.includes(w))) return 0;
    if (LAST.some(w => t.includes(w)))  return max - 1;
    if (max >= 2 && MID.some(w => t.includes(w))) return Math.floor((max - 1) / 2);
    return null;
  }

  /** choice/feedback/提案ボタン共通の選択解釈：番号 → 曖昧な序数表現、の順で試す。
   *  どちらも該当しなければ null（自由文として別途扱う、または「番号でお答えください」案内）。 */
  _parseChoiceSelection(text, max) {
    const byNumber = this._parseChoiceNumber(text, max);
    if (byNumber != null) return byNumber;
    return this._parseChoiceOrdinal(text, max);
  }

  /** 入力中の「・・・」アニメ（アシスタントの考え中とお揃い・右寄せのユーザー吹き出し）。 */
  _showUserTyping() {
    if (document.getElementById('userTypingIndicator')) return;
    const container = document.getElementById('chatMessages');
    if (!container) return;
    const wrapper = document.createElement('div');
    wrapper.className = 'message user typing-indicator user-typing';
    wrapper.id = 'userTypingIndicator';
    wrapper.innerHTML = `<div class="message-bubble"><span class="typing-dots"><span></span><span></span><span></span></span></div>`;
    container.appendChild(wrapper);
    container.scrollTop = container.scrollHeight;
  }
  _hideUserTyping() { document.getElementById('userTypingIndicator')?.remove(); }

  /** ソフトキャンセル：以降の新規API発行を止め(mcpが_cancelledを見る)、UIを即復帰、結果描画を抑止。 */
  _cancelQuery() {
    if (this._cancelled) return;
    this._cancelled = true;                 // mcp/queryEngine が参照して中断
    this._querying   = false;               // ロック解除（直後に新規クエリを送れるように。古い
                                             // 実行のfinallyは_uiGen世代ガードにより後始末をしない）
    this._resolvePendingWaits(null);        // 確認待ち中の停止で run() がハングしないよう待ちを解放
    this._hideThinking();
    this._hideTypingIndicator();
    this._hideUserTyping();
    this.addMessage('l0', LANG[this._lang].cancelled); // キャンセルの受領も会話エージェント(L0)の声で
    this._setProcessing(false); // 停止(■)→送信(➤)へ復帰
    const input = document.getElementById('chatInput');
    if (input) { input.disabled = false; input.focus(); }
  }

  /** エラー表示＋緑の「やり直す」ボタン（同じクエリを再実行）。通信/上限などを細分化して文言化。 */
  _showErrorWithRetry(err, retryText) {
    this.addMessage('error', this._errorText(err), { retry: retryText });
    // デバッグモードでは生のエラー内容（スタック/メッセージ）も併記して原因追跡できるようにする。
    if (this._debugMode && err) this.addMessage('debug', `⚠️ ${err.message || String(err)}${err.stack ? '\n' + err.stack : ''}`);
  }

  /** エラー種別を文言化（通信・タイムアウト・レート制限など）。 */
  _errorText(err) {
    const t = LANG[this._lang];
    const m = (err && err.message ? String(err.message) : '').toLowerCase();
    if (/abort|cancel/.test(m))                       return t.errCancelled;
    if (/rate|429|too many/.test(m))                  return t.errRateLimit;
    if (/timeout|timed out|etimedout/.test(m))        return t.errTimeout;
    if (/network|failed to fetch|fetch|econn|dns|offline/.test(m)) return t.errNetwork;
    return `${t.errGeneric}${err?.message ? `（${err.message}）` : ''}`;
  }

  _resetChat() {
    this.messages = [];
    this._lastAgentCategory = null; // クリア後は次のメッセージで必ず話者ラベルを表示させる
    if (this.mapboxMCP) {
      this.mapboxMCP._sbRequests  = 0;
      this.mapboxMCP._tqRequests  = 0;
      this.mapboxMCP._tqCacheHits = 0;
      this.mapboxMCP._isoRequests  = 0;
      this.mapboxMCP._isoCacheHits = 0;
      this.mapboxMCP._matrixRequests = 0;
      this.mapboxMCP._tqCache.clear();
      this.mapboxMCP._poiGridCache?.clear();
      this.mapboxMCP._searchResultCache?.clear();
      this.mapboxMCP._resultBuffer?.clear();
      this.mapboxMCP._resultIdCounter = 0;
      this.mapboxMCP._primarySearchIds?.clear();
    }
    this._resetFlowState();
    this._conditionTracker = [];
    this._lastProximity    = null;
    // 保留中の待ち（デバッグ一時停止/自由入力/フィードバック/選択）をまとめて解決して解放。
    // unknown value(null) → 各フローは何もせず run() が綺麗に戻り、入力が再有効化される。
    this._resolvePendingWaits(null);
    this._hideUserTyping();
    // [fix] 入力欄の再有効化を非同期の巻き戻り(run()→_execQuery.finally)に依存しない。
    // クエリ実行中（フィードバック/ヒント/デバッグ一時停止に達する前＝解決すべき保留が無い状態）に
    // クリアすると、その巻き戻りが発生せず _querying=true / input.disabled=true が残り、空パネルなのに
    // 入力できないバグになる。ここで明示的に中断＋ロック解除＋強制再有効化する（クリア後は必ず入力可能に）。
    // 並行実行の旧run()は _execQuery の _advanceMapGen による世代ガードで描画を止めるので安全。
    this._cancelled = true;   // 実行中クエリを中断（run()/mcp が参照して停止）
    this._querying  = false;  // 実行ロック解除
    { const _in = document.getElementById('chatInput');
      if (_in) _in.disabled = false; }
    this._setProcessing(false); // 送信ボタンを送信(➤)に戻す
    // Hide the in-progress "検索しています" widget immediately (belt-and-braces;
    // _handleSend's finally also hides it once the resolved run() returns).
    this._hideThinking?.();
    // Remove probable area polygon
    this._removeProbableArea();
    this.clearMapElements();
    this._clearDebugLayers();
    if (this.finalMarker) { this.finalMarker.remove(); this.finalMarker = null; }
    document.getElementById('resolutionPanel')?.remove();
    document.getElementById('chatMessages').innerHTML = '';
    document.getElementById('thinkingSteps').innerHTML = '';
    document.getElementById('mapStatus').textContent = '地図の準備ができました';
    const examples = document.getElementById('examplesArea');
    if (examples) examples.style.display = '';
    this.addMessage('l0', LANG[this._lang].welcome);
  }

  /**
   * Render candidate markers by tier (JS-driven scoring).
   * gold = full match, top score (stands out dramatically when scores spread)
   * silver = full match, lower score
   * match = full match, flat distribution (no meaningful winner → all equal)
   * bronze = partial match
   * none = no condition matched (shown only when nothing else matched)
   */
  _renderTierMarkers(candidates) {
    if (!this._mapActive()) return; // 地図OFF: マーカー/flyTo はスキップ（候補パネルは別途表示される）
    this.candidateMarkers.forEach(m => m.remove());
    this.candidateMarkers = [];
    this._openPopupMarker = null; // 表示中ポップアップの追跡もリセット（同時1個の原則）
    if (!candidates || candidates.length === 0) return;

    // Rank-based tiers. Full-match (full1/2/3/full) pulse; top 3 get callouts; #1 focused.
    // 色・サイズ等は共有の TIER_STYLE を単一ソースとして参照（static画像と表示を揃える）。
    const TIER = LocationFinderApp.TIER_STYLE;

    // Draw lower tiers first so #1 ends up on top
    const order = ['none', 'partial', 'full', 'full3', 'full2', 'full1'];
    const sorted = [...candidates].sort((a, b) => order.indexOf(a._tier) - order.indexOf(b._tier));

    const topMarkers = {}; // tier → marker (full1/2/3) for callouts + focus
    for (const place of sorted) {
      const tier = TIER[place._tier] || TIER.none;
      const lng = place.longitude ?? place.lng;
      const lat = place.latitude  ?? place.lat;
      if (lng == null || lat == null) continue;

      // Outer element: Mapbox controls its `transform` for positioning — do NOT
      // apply any CSS transform here (would fight Mapbox and make markers jump).
      const el = document.createElement('div');
      el.className = `tier-marker-wrap tier-${place._tier}`;
      el.style.zIndex = String(tier.z);

      // Inner element: all visual styling + hover/pulse animation live here.
      const dot = document.createElement('div');
      dot.className = `tier-dot${tier.glow ? ' tier-glow' : ''}`;
      // Full-match tiers (gold/silver/match) pulse in their OWN color (--pulse drives the
      // radar ring + halo). Partial/参考 don't pulse.
      dot.style.cssText =
        `width:${tier.size}px;height:${tier.size}px;background:${tier.color};` +
        `border:2px solid ${tier.ring};border-radius:50%;` +
        `box-shadow:${tier.glow ? `0 0 0 4px ${tier.color}59, 0 0 16px 4px ${tier.color}99` : '0 1px 4px rgba(0,0,0,.4)'};` +
        `cursor:pointer;display:flex;align-items:center;justify-content:center;` +
        `font-size:${Math.round(tier.size*0.5)}px;color:#1a1000;font-weight:700;line-height:1;`;
      if (tier.glow) dot.style.setProperty('--pulse', tier.color);
      if (tier.badge) dot.textContent = tier.badge; // rank number on top-3
      el.title = `${tier.label}: ${place.name || '(名前なし)'}（クリックで評価ステップを表示）`;
      el.appendChild(dot);

      const mi = place._matchInfo || {};
      const scorePct = mi.score != null ? Math.round(mi.score * 100) : null;
      // L2 relevance (4段階): definitely=絶対そう / probably=多分そう / unknown=わからない。
      // 「違う」は評価前に除外済みなので、ここに来るのは上記3つのみ。
      const REL = {
        definitely: { stars: '★★★', text: '絶対そう',   color: '#16a34a' },
        probably:   { stars: '★★☆', text: '多分そう',   color: '#84cc16' },
        unknown:    { stars: '★☆☆', text: 'わからない', color: '#64748b' },
      };
      const rel = REL[mi.relevance];
      const popupHTML =
        `<div style="font-weight:700;color:${tier.color}">${tier.badge} ${tier.label}${scorePct != null ? `（スコア ${scorePct}）` : ''}</div>` +
        `<strong>${_esc(place.name || '(名前なし)')}</strong>` +
        (rel ? `<div class="popup-reason" style="color:${rel.color}">関連性 ${rel.stars} ${rel.text}</div>` : '') +
        (mi.floors != null ? `<div class="popup-reason">🏢 ${mi.floors}階相当</div>` : '') +
        (mi.labels?.length ? `<div class="popup-reason">✓ ${_esc(mi.labels.join('、'))}${mi.total ? `（${mi.hit}/${mi.total}）` : ''}</div>` : '');

      const marker = new mapboxgl.Marker({ element: el })
        .setLngLat(_safeLL(lng, lat))
        .setPopup(new mapboxgl.Popup({ offset: tier.size / 2 + 6, closeButton: false }).setHTML(popupHTML))
        .addTo(this.map);
      marker._candId = place.id; // link to dialogue-panel candidate rows
      dot.addEventListener('click', () => {
        const wasOpen = marker.getPopup()?.isOpen();
        // 同時に開くポップアップは常に1個まで：別マーカーが開いていれば先に閉じる
        if (this._openPopupMarker && this._openPopupMarker !== marker) this._openPopupMarker.togglePopup();
        marker.togglePopup();
        this._openPopupMarker = wasOpen ? null : marker;
        if (this._debugMode) this._highlightStep('step-eval');
      });
      this.candidateMarkers.push(marker);
      if (['full1', 'full2', 'full3'].includes(place._tier)) topMarkers[place._tier] = { marker, lng, lat };
    }

    // Callouts on the top 3 full-match (最有力/2番目/3番目), map focus on the #1.
    // #3→#2→#1の順に表示し、次を開く前に前のものを閉じる（最終的に#1だけ残る）。
    // ※以前は['full1','full2','full3']の順で回しており、最後に処理されるfull3が開いたまま
    // 残ってしまうバグがあった（コメントの意図と実装が逆転していた、2026-10-19修正）。
    ['full3', 'full2', 'full1'].forEach((t, i) => {
      if (!topMarkers[t]) return;
      setTimeout(() => {
        const m = topMarkers[t].marker;
        if (this._openPopupMarker && this._openPopupMarker !== m) this._openPopupMarker.togglePopup();
        m.togglePopup();
        this._openPopupMarker = m;
      }, 500 + i * 250);
    });
    if (topMarkers.full1) {
      const top = topMarkers.full1;
      try {
        // pitch: 60度(=最大pitch)に傾けてNo.1候補を中心に据え、到着後は
        // _startOrbitAnimationが永続的にbearingを回し続ける演出につなぐ(2026-10-19)。
        this.map.flyTo({ center: _safeLL(top.lng, top.lat), zoom: 16, pitch: 60, duration: 900, essential: true });
        this.map.once('moveend', () => this._startOrbitAnimation());
      } catch (_) {}
    }
  }

  /**
   * 特定後、No.1候補を中心にした視点のまま地図を永続的に回転させる演出（クルクル回る）。
   * 次の検索が始まる/結果がクリアされる(clearMapElements)まで回り続ける。
   * 開いている吹き出し(popup)は回転中ずっと位置追従させると揺れて見えるため、回転開始時に閉じる
   * （マーカーをクリックすれば個別に再度開ける＝通常の操作は損なわない）。
   */
  _startOrbitAnimation() {
    this._stopOrbitAnimation(); // 二重起動防止
    if (this._openPopupMarker) { this._openPopupMarker.togglePopup(); this._openPopupMarker = null; }
    const ROTATION_MS = 90000; // 1周にかける時間(ms)。ゆっくり回す
    this._orbitStartTs = null;
    const step = (ts) => {
      if (this._orbitStartTs == null) this._orbitStartTs = ts;
      const elapsed = ts - this._orbitStartTs;
      this.map.setBearing((elapsed / ROTATION_MS) * 360 % 360);
      this._orbitRAF = requestAnimationFrame(step);
    };
    this._orbitRAF = requestAnimationFrame(step);
  }

  /** 回転演出を止める（新しい検索の開始時・結果クリア時に呼ぶ）。 */
  _stopOrbitAnimation() {
    if (this._orbitRAF) { cancelAnimationFrame(this._orbitRAF); this._orbitRAF = null; }
    this._orbitStartTs = null;
  }

  // ─────────────────────────────────────────────────────────────
  // Candidate list in dialogue panel + feedback (ground-truth capture)
  // ─────────────────────────────────────────────────────────────

  static _TIER_ICON = { full1: '🥇', full2: '🥈', full3: '🥉', full: '🟢', partial: '🔸', none: '⚪' };

  // ティア別の見た目（色・サイズ等）の【単一ソース】。interactive マーカーと Static Images API
  // の両方がこれを参照する（仕様変更時に両者がブレないように）。color は #RRGGBB。
  static TIER_STYLE = {
    full1: { size: 22, color: '#f59e0b', ring: '#fde68a', z: 6, glow: true,  label: '🏅 最有力(全一致)', badge: '1' },
    full2: { size: 18, color: '#f59e0b', ring: '#fcd34d', z: 5, glow: true,  label: '2番目(全一致)',    badge: '2' },
    full3: { size: 16, color: '#f59e0b', ring: '#fcd34d', z: 4, glow: true,  label: '3番目(全一致)',    badge: '3' },
    full:  { size: 13, color: '#60a5fa', ring: '#bfdbfe', z: 3, glow: true,  label: '全一致',           badge: '' },
    partial:{ size: 11, color: '#94a3b8', ring: '#cbd5e1', z: 2, glow: false, label: '部分一致',         badge: '' },
    none:  { size: 9,  color: '#64748b', ring: '#475569', z: 1, glow: false, label: '参考',             badge: '' },
  };

  // Per-condition colors for Step1 collection (distinct from target=teal, proximity=orange,
  // eval=violet). Indexed by condition order (ci); MAX_CONDITIONS caps at 5.
  static COND_PALETTE = ['#a855f7', '#ec4899', '#eab308', '#22c55e', '#f43f5e'];

  /**
   * Render candidates as a clickable list in the conversation panel, each with
   * ✓正解 / ✗違う feedback buttons. Feedback is stored in localStorage as ground
   * truth (shared between operator and Claude via CSV export). Available in both
   * normal and debug mode.
   */
  _renderCandidatePanel(full, partial, none, droppedNote) {
    this._hideTypingIndicator();
    this._hideCancelBtn(); // 候補が出たらキャンセルは不要（以降はフィードバック/絞り込み）
    const rows = [...(full || []), ...(partial || [])];
    if (rows.length === 0 && (!none || none.length === 0)) return;

    const container = document.getElementById('chatMessages');
    const wrapper = document.createElement('div');
    wrapper.className = 'message candidates';
    this._appendAgentLabel(wrapper, 'proc');

    const panel = document.createElement('div');
    panel.className = 'candidate-panel';

    // 上限超過で除外した条件を結果の場所でも明示（透明化A）。冒頭の早出し吹き出しは別途残る。
    if (droppedNote) {
      const dn = document.createElement('div');
      dn.className = 'candidate-dropped';
      dn.textContent = droppedNote;
      panel.appendChild(dn);
    }

    // 地図OFF時: 候補パネル先頭に静的地図（Static Images API）を差し込む。上位5件をピン表示。
    // 画像サイズは 320×180 固定なので、その比率の枠を先に確保（レイアウトシフト防止）し、
    // 読み込み中はプレースホルダを表示。画像は非同期で読み込み、届いたら差し替える
    // （候補パネル自体はここで即描画され、画像待ちでブロックしない）。
    if (this._mapOff) {
      const url = this._buildStaticMapUrl([...(full || []), ...(partial || []), ...(none || [])]);
      if (url) {
        if (this.mapboxMCP) this.mapboxMCP._siRequests = (this.mapboxMCP._siRequests || 0) + 1; // Static Images API 1リクエスト
        const L = LANG[this._lang];
        const fig = document.createElement('figure');
        fig.className = 'static-map';

        const box = document.createElement('div');
        box.className = 'static-map-box'; // aspect-ratio 320/180 で領域を先に確保

        const loading = document.createElement('div');
        loading.className = 'static-map-loading';
        loading.textContent = L.staticMapLoading;

        const img = document.createElement('img');
        img.alt = L.staticMapAlt;
        img.decoding = 'async';
        // ハンドラを src より先に設定（キャッシュ即時ロードの取りこぼし防止）
        img.onload  = () => { box.classList.add('loaded'); };
        img.onerror = () => { box.classList.add('error'); loading.textContent = L.staticMapError; };
        img.src = url;

        box.appendChild(loading);
        box.appendChild(img);
        fig.appendChild(box);

        const cap = document.createElement('figcaption');
        cap.textContent = L.staticMapCap;
        fig.appendChild(cap);

        panel.appendChild(fig);
      }
    }

    // Header + export
    const header = document.createElement('div');
    header.className = 'candidate-header';
    header.innerHTML = `<span>候補 ${rows.length}件 — 正しい結果を教えてください</span>`;
    const exportBtn = document.createElement('button');
    exportBtn.className = 'cand-export-btn';
    exportBtn.textContent = '⬇ CSV';
    exportBtn.title = '蓄積したフィードバックをCSVで書き出す';
    exportBtn.onclick = () => this._exportFeedback();
    header.appendChild(exportBtn);
    panel.appendChild(header);

    const rowEls = [];
    rows.forEach((c, i) => {
      const mi = c._matchInfo || {};
      const lng = c.longitude ?? c.lng, lat = c.latitude ?? c.lat;
      const icon = LocationFinderApp._TIER_ICON[c._tier] || '🟢';
      const scorePct = mi.score != null ? Math.round(mi.score * 100) : '-';
      const dist = c.distance != null ? ` ・${c.distance}m` : '';

      const row = document.createElement('div');
      row.className = 'cand-row';
      const line = document.createElement('div');
      line.className = 'cand-line';
      line.innerHTML =
        `<span class="cand-rank">${i + 1}</span>` +
        `<span class="cand-icon">${icon}</span>` +
        `<span class="cand-name">${_esc(c.name || '(名前なし)')}</span>` +
        `<span class="cand-score">${scorePct}${dist}</span>`;
      row.appendChild(line);
      row.title = 'クリックで地図上の位置へ';
      row.addEventListener('click', () => this._focusCandidate(c.id, lng, lat));

      // なぜこの候補か（満たした条件・階数）を名前の下に表示。反転条件は（がない/ではない）付き。
      const reasons = Array.isArray(mi.reasons) ? mi.reasons : [];
      if (reasons.length) {
        const rz = document.createElement('div');
        rz.className = 'cand-reasons';
        rz.innerHTML = reasons.map(r => `<span class="cand-reason">${_esc(r)}</span>`).join('');
        row.appendChild(rz);
      }

      const fb = document.createElement('div');
      fb.className = 'cand-fb';
      const mk = (txt, label, cls) => {
        const b = document.createElement('button');
        b.className = `cand-fb-btn ${cls}`;
        b.textContent = txt;
        b.onclick = (e) => {
          e.stopPropagation();
          this._recordFeedback(c, label, i + 1);
          fb.querySelectorAll('.cand-fb-btn').forEach(x => x.classList.remove('chosen'));
          b.classList.add('chosen');
        };
        return b;
      };
      fb.appendChild(mk('✓ 正解', 'correct', 'ok'));
      fb.appendChild(mk('✗ 違う', 'wrong', 'ng'));
      line.appendChild(fb);
      panel.appendChild(row);
      rowEls.push(row);
    });

    // Show only the top 5; reveal the rest via "もっと表示".
    const LIMIT = 5;
    if (rowEls.length > LIMIT) {
      rowEls.slice(LIMIT).forEach(r => { r.style.display = 'none'; });
      const more = document.createElement('button');
      more.className = 'cand-more-btn';
      const en = this._lang === 'en';
      more.textContent = en ? `▼ Show more (${rowEls.length - LIMIT} more)` : `▼ もっと表示（残り${rowEls.length - LIMIT}件）`;
      more.onclick = () => { rowEls.slice(LIMIT).forEach(r => { r.style.display = ''; }); more.remove(); };
      panel.appendChild(more);
    }

    // Panel-level: no correct candidate exists (critical for the all_far regime)
    const footer = document.createElement('div');
    footer.className = 'candidate-footer';
    const noneBtn = document.createElement('button');
    noneBtn.className = 'cand-none-btn';
    noneBtn.textContent = 'この中に正解はない（該当なし）';
    noneBtn.onclick = () => {
      this._recordFeedback(null, 'none', null);
      noneBtn.classList.add('chosen');
      noneBtn.textContent = '記録しました：該当なし';
    };
    footer.appendChild(noneBtn);
    if (none && none.length) {
      const n = document.createElement('span');
      n.className = 'cand-none-count';
      n.textContent = `（参考: 条件未一致 ${none.length}件は非表示）`;
      footer.appendChild(n);
    }
    panel.appendChild(footer);

    // 処理ビューOFF時は詳細（候補リスト・地図・CSV等）を折りたたむ（会話モード向け）。
    // L0の口頭説明(describeResults)だけでは件数・スコア詳細・地図の完全な代替にはならないため、
    // 情報自体は生成したまま初期表示だけ最小化し、ボタンで展開できるようにする。
    // 機能（クリック選択・正解/違うボタン等）は無変更。
    if (this._processingViewOff) {
      const details = document.createElement('details');
      const dsum = document.createElement('summary');
      const en = this._lang === 'en';
      dsum.textContent = en ? `▸ View candidates (${rows.length})` : `▸ 候補を見る（${rows.length}件）`;
      dsum.style.cssText = 'cursor:pointer;opacity:.85;margin:0 0 8px;user-select:none';
      details.appendChild(dsum);
      Array.from(panel.children).forEach(child => details.appendChild(child));
      panel.appendChild(details);
    }

    wrapper.appendChild(panel);
    container.appendChild(wrapper);
    container.scrollTop = container.scrollHeight;
  }

  /** Fly to a candidate and open its map popup. */
  _focusCandidate(id, lng, lat) {
    if (!this._mapActive() || lng == null || lat == null) return; // 地図OFF: 何もしない
    this.map.flyTo({ center: [lng, lat], zoom: 16, duration: 800, essential: true });
    const marker = (this.candidateMarkers || []).find(m => m._candId === id);
    if (marker && !marker.getPopup().isOpen()) marker.togglePopup();
  }

  /**
   * Append one ground-truth feedback row to localStorage.
   * label: 'correct' | 'wrong' | 'none'. Records the place identity + the scoring
   * params in effect, so labels stay valid even after the scoring is retuned.
   */
  _recordFeedback(candidate, label, rank) {
    const mi = candidate?._matchInfo || {};
    const row = {
      ts:           new Date().toISOString(),
      query:        this._lastQuery || '',
      label,
      candidate_id: candidate?.id ?? '',
      name:         candidate?.name ?? '',
      lat:          candidate?.latitude ?? candidate?.lat ?? '',
      lng:          candidate?.longitude ?? candidate?.lng ?? '',
      rank:         rank ?? '',
      score:        mi.score ?? '',
      tier:         candidate?._tier ?? '',
      relevance:    candidate?._relevance ?? '',
      w_rel:        this.config.SCORE_WEIGHT_RELEVANCE ?? '',
      w_cond:       this.config.SCORE_WEIGHT_CONDITION ?? '',
      w_anchor:     this.config.SCORE_WEIGHT_ANCHOR ?? '',
      decisiveness: this.config.SCORE_DECISIVENESS ?? '',
      gold_min:     this.config.GOLD_MIN_SCORE ?? '',
    };
    let all = [];
    try { all = JSON.parse(localStorage.getItem('geonator_feedback') || '[]'); } catch (_) {}
    all.push(row);
    try { localStorage.setItem('geonator_feedback', JSON.stringify(all)); } catch (_) {}
  }

  /** Export accumulated feedback as a downloadable CSV. */
  _exportFeedback() {
    let all = [];
    try { all = JSON.parse(localStorage.getItem('geonator_feedback') || '[]'); } catch (_) {}
    if (!all.length) { this.addMessage('assistant', 'フィードバックはまだ記録されていません。'); return; }

    const cols = ['ts','query','label','candidate_id','name','lat','lng','rank','score','tier','relevance','w_rel','w_cond','w_anchor','decisiveness','gold_min'];
    const esc = v => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const csv = [cols.join(',')].concat(all.map(r => cols.map(c => esc(r[c])).join(','))).join('\n');

    const blob = new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `geonator_feedback_${new Date().toISOString().slice(0,10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    this.addMessage('assistant', `フィードバック ${all.length}件 を CSV でエクスポートしました。`);
  }

  // ═══════════════════════════════════════════════════════════════
  // Frontend Map-Visualization Tools (exposed to Claude via tools array)
  // Based on spec §5: リアクティブ地図操作ツール
  // ═══════════════════════════════════════════════════════════════

  /**
   * draw_search_boundary
   * Renders a semi-transparent blue polygon showing the search area.
   * @param {number[]} bbox - [minX, minY, maxX, maxY]
   */
  drawSearchBoundary(rawBbox) {
    // Enforce ±500m max (same cap as MCP side)
    const bbox = _capBBoxFE(rawBbox);
    const [minX, minY, maxX, maxY] = bbox;
    const idx = this._mapLayerRegistry.length;
    const p   = `bbox-${idx}`;

    const midLat = (minY + maxY) / 2;
    const wm = Math.round(Math.abs(maxX - minX) * 111320 * Math.cos(midLat * Math.PI / 180));
    const hm = Math.round(Math.abs(maxY - minY) * 110540);
    const sbLabel = wm === hm ? `${wm}m` : `${wm}×${hm}m`;

    const meta = { tool: 'draw_search_boundary', turn: this._currentTurn, params: sbLabel };

    const geojson = {
      type: 'FeatureCollection',
      features: [{
        type: 'Feature',
        geometry: {
          type: 'Polygon',
          coordinates: [[ [minX,minY],[maxX,minY],[maxX,maxY],[minX,maxY],[minX,minY] ]],
        },
        properties: meta,
      }],
    };

    this.map.addSource(`${p}-poly`, { type: 'geojson', data: geojson });
    this.map.addLayer({ id: `${p}-fill`, type: 'fill', source: `${p}-poly`,
      paint: { 'fill-color': '#3b82f6', 'fill-opacity': 0.12 } });
    this.map.addLayer({ id: `${p}-line`, type: 'line', source: `${p}-poly`,
      paint: { 'line-color': '#60a5fa', 'line-width': 2, 'line-dasharray': [4, 2] } });

    this.map.on('click', `${p}-fill`, (e) => this._showLayerPopup(e.lngLat, e.features[0].properties));
    this.map.on('mouseenter', `${p}-fill`, () => { this.map.getCanvas().style.cursor = 'pointer'; });
    this.map.on('mouseleave', `${p}-fill`, () => { this.map.getCanvas().style.cursor = ''; });

    this.map.addSource(`${p}-lbl`, { type: 'geojson', data: {
      type: 'FeatureCollection',
      features: [{ type: 'Feature',
        geometry: { type: 'Point', coordinates: [(minX + maxX) / 2, maxY] },
        properties: { label: sbLabel } }],
    }});
    this.map.addLayer({ id: `${p}-sym`, type: 'symbol', source: `${p}-lbl`,
      layout: { 'text-field': ['get', 'label'], 'text-size': 11, 'text-anchor': 'bottom',
                'text-offset': ['literal', [0, -0.3]],
                'text-allow-overlap': true, 'text-ignore-placement': true },
      paint: { 'text-color': '#60a5fa', 'text-halo-color': 'rgba(8,13,26,0.9)', 'text-halo-width': 1.5 } });

    this._mapLayerRegistry.push({
      layers:  [{ id: `${p}-fill`, type: 'fill' }, { id: `${p}-line`, type: 'line' },
                { id: `${p}-sym`,  type: 'symbol' }],
      sources: [`${p}-poly`, `${p}-lbl`],
      gen:     this._mapGen,
    });

    this.map.fitBounds([[minX, minY], [maxX, maxY]], { padding: 70, duration: 1200 });

    return '検索範囲を地図に描画しました';
  }

  /**
   * clear_map_elements
   * Removes all search-boundary polygons and candidate markers.
   */
  clearMapElements() {
    this._stopOrbitAnimation(); // 新しい検索の開始時は前回の回転演出を止める
    this.candidateMarkers.forEach(m => m.remove());
    this.candidateMarkers = [];
    this._removeProbableArea();
    this._clearMapLayers();
    return 'マップ要素をクリアしました';
  }

  /**
   * finalize_location_marker
   * Plants the confirmed 📍 pin and flies the camera in.
   * @param {number} lat
   * @param {number} lng
   * @param {string} address
   */
  finalizeLocationMarker(lat, lng, address) {
    if (this.finalMarker) { this.finalMarker.remove(); this.finalMarker = null; }

    const el = document.createElement('div');
    el.className   = 'final-marker';
    el.textContent = '📍';

    const popup = new mapboxgl.Popup({ offset: [0, -20], closeOnClick: false })
      .setHTML(
        `<span class="popup-confirmed">確定</span>` +
        `<br><strong>${_esc(address)}</strong>` +
        `<div class="popup-address">${lat.toFixed(6)}, ${lng.toFixed(6)}</div>`
      );

    this.finalMarker = new mapboxgl.Marker({ element: el, anchor: 'bottom' })
      .setLngLat(_safeLL(lng, lat))
      .setPopup(popup)
      .addTo(this.map);

    this.finalMarker.togglePopup();

    this.map.flyTo({ center: _safeLL(lng, lat), zoom: 17, duration: 2000, essential: true });

    document.getElementById('mapStatus').textContent = `📍 ${address}`;

    this._finalizedDuringLoop = true; // ループ終了後にパネルを表示するフラグ
    return `確定: ${address} [${lat}, ${lng}]`;
  }

  // ─────────────────────────────────────────────────────────────
  // Internal: boundary layer cleanup
  // ─────────────────────────────────────────────────────────────

  _removeBoundaryLayers() {
    ['search-boundary-fill', 'search-boundary-line', 'sb-label-sym'].forEach(id => {
      try { this.map.removeLayer(id); } catch (_) {}
    });
    ['search-boundary', 'sb-label'].forEach(id => {
      try { this.map.removeSource(id); } catch (_) {}
    });
  }

  // ─────────────────────────────────────────────────────────────
  // Debug visualization layers
  // ─────────────────────────────────────────────────────────────


  /** Initialize persistent GeoJSON sources/layers for debug visualization. */
  _initDebugLayers() {
    this._dbg = {
      proximity:   { type: 'FeatureCollection', features: [] },
      searchHits:  { type: 'FeatureCollection', features: [] },
      tqHits:      { type: 'FeatureCollection', features: [] },
      bboxes:      { type: 'FeatureCollection', features: [] },
      bboxLabels:  { type: 'FeatureCollection', features: [] },
      narrowBbox:  { type: 'FeatureCollection', features: [] },  // overflow re-anchor narrowed search bbox
      narrowLabels:{ type: 'FeatureCollection', features: [] },
      evalPolys:   { type: 'FeatureCollection', features: [] },  // Step2 isochrone/radius reach polygons
      grid:        { type: 'FeatureCollection', features: [] },  // Tilequery collection grid (per-point radius circles)
      gridPts:     { type: 'FeatureCollection', features: [] },  // Tilequery grid center points
      gridSkip:    { type: 'FeatureCollection', features: [] },  // grid points NOT queried (donut hole skip etc.)
      clusters:    { type: 'FeatureCollection', features: [] },  // DBSCAN cluster centers
      routeBuf:    { type: 'FeatureCollection', features: [] },
      routeLine:   { type: 'FeatureCollection', features: [] },
      routeLabels: { type: 'FeatureCollection', features: [] },
    };

    const add = (id, data, layers) => {
      this.map.addSource(id, { type: 'geojson', data });
      layers.forEach(l => this.map.addLayer({ source: id, ...l }));
    };

    // Orange: proximity center point
    add('dbg-proximity', this._dbg.proximity, [{
      id: 'dbg-proximity-c', type: 'circle',
      paint: { 'circle-radius': 8, 'circle-color': '#f97316', 'circle-opacity': 0.95,
               'circle-stroke-width': 2, 'circle-stroke-color': '#fff' },
    }]);

    // Orange dashed: search bbox
    add('dbg-bboxes', this._dbg.bboxes, [{
      id: 'dbg-bboxes-l', type: 'line',
      paint: { 'line-color': '#f97316', 'line-width': 1.5,
               'line-dasharray': ['literal', [3, 2]], 'line-opacity': 0.75 },
    }]);

    // Purple: Step2 evaluation reach polygons (isochrone / radius circle)
    add('dbg-eval-polys', this._dbg.evalPolys, [
      { id: 'dbg-eval-polys-fill', type: 'fill',
        paint: { 'fill-color': '#8b5cf6', 'fill-opacity': 0.07 } },
      { id: 'dbg-eval-polys-line', type: 'line',
        paint: { 'line-color': '#a78bfa', 'line-width': 1, 'line-opacity': 0.5,
                 'line-dasharray': ['literal', [2, 2]] } },
    ]);

    // Emerald: Tilequery collection grid — per-point radius circles + center dots.
    // Drawn under the hit points so hits stay readable. Debug-mode only.
    add('dbg-grid', this._dbg.grid, [
      { id: 'dbg-grid-fill', type: 'fill',
        paint: { 'fill-color': '#10b981', 'fill-opacity': 0.1 } },
      { id: 'dbg-grid-line', type: 'line',
        paint: { 'line-color': '#34d399', 'line-width': 1.5, 'line-opacity': 0.9 } },
    ]);
    add('dbg-grid-pts', this._dbg.gridPts, [{
      id: 'dbg-grid-pts-c', type: 'circle',
      paint: { 'circle-radius': 3, 'circle-color': '#34d399', 'circle-opacity': 1,
               'circle-stroke-width': 1, 'circle-stroke-color': '#064e3b' },
    }]);

    // Rose (dashed): grid circles that were NOT queried (donut hole skip). Shown so the
    // saved coverage is visible against the queried grid.
    add('dbg-grid-skip', this._dbg.gridSkip, [
      { id: 'dbg-grid-skip-fill', type: 'fill',
        paint: { 'fill-color': '#f43f5e', 'fill-opacity': 0.04 } },
      { id: 'dbg-grid-skip-line', type: 'line',
        paint: { 'line-color': '#fb7185', 'line-width': 1.4, 'line-opacity': 0.85,
                 'line-dasharray': ['literal', [2, 2]] } },
    ]);

    // Teal: Search Box hit points + labels
    add('dbg-search-hits', this._dbg.searchHits, [
      {
        id: 'dbg-search-hits-c', type: 'circle',
        paint: { 'circle-radius': 5, 'circle-color': '#06b6d4', 'circle-opacity': 0.8,
                 'circle-stroke-width': 1, 'circle-stroke-color': '#fff' },
      },
      {
        id: 'dbg-search-hits-l', type: 'symbol',
        layout: {
          'text-field':            ['get', 'name'],
          'text-size':             10,
          'text-offset':           ['literal', [0.7, 0]],
          'text-anchor':           'left',
          'text-allow-overlap':    false,
          'text-ignore-placement': false,
          'text-max-width':        8,
        },
        paint: {
          'text-color':       '#06b6d4',
          'text-halo-color':  'rgba(8,13,26,0.85)',
          'text-halo-width':  1.2,
        },
      },
    ]);

    // Purple: Tilequery hit points + labels
    // Condition hits colored per-condition by `ci` (condition index), so target and each
    // condition_n are visually distinct in Step1 collection.
    const P = LocationFinderApp.COND_PALETTE;
    // wrap ci by palette length so it stays consistent with the legend (which also wraps)
    const condColor = ['match', ['%', ['coalesce', ['get', 'ci'], 0], P.length], ...P.flatMap((c, i) => [i, c]), P[0]];
    add('dbg-tq-hits', this._dbg.tqHits, [
      {
        id: 'dbg-tq-hits-c', type: 'circle',
        paint: { 'circle-radius': 5, 'circle-color': condColor, 'circle-opacity': 0.8,
                 'circle-stroke-width': 1, 'circle-stroke-color': '#fff' },
      },
      {
        id: 'dbg-tq-hits-l', type: 'symbol',
        layout: {
          'text-field':            ['get', 'name'],
          'text-size':             10,
          'text-offset':           ['literal', [0.7, 0]],
          'text-anchor':           'left',
          'text-allow-overlap':    false,
          'text-ignore-placement': false,
          'text-max-width':        8,
        },
        paint: {
          'text-color':       condColor,
          'text-halo-color':  'rgba(8,13,26,0.85)',
          'text-halo-width':  1.2,
        },
      },
    ]);

    // Violet: Route corridor buffer fill + route line
    // Primary = 不透明・太い / 代替ルート = 半透明・細い
    add('dbg-route-buf', this._dbg.routeBuf, [{
      id: 'dbg-route-buf-f', type: 'fill',
      paint: {
        'fill-color': '#8b5cf6',
        'fill-opacity': ['case', ['get', 'primary'], 0.15, 0.07],
      },
    }]);
    add('dbg-route-line', this._dbg.routeLine, [{
      id: 'dbg-route-line-l', type: 'line',
      paint: {
        'line-color': '#8b5cf6',
        'line-width':   ['case', ['get', 'primary'], 6, 3],
        'line-opacity': ['case', ['get', 'primary'], 1.0, 0.5],
        'line-dasharray': ['case', ['get', 'primary'], ['literal', [1]], ['literal', [4, 2]]],
      },
    }]);

    // Size labels for bboxes (shown outside top edge)
    const labelPaint = {
      'text-color':      '#f97316',
      'text-halo-color': 'rgba(8,13,26,0.9)',
      'text-halo-width': 1.5,
    };
    const labelLayout = (anchor, offset) => ({
      'text-field':            ['get', 'label'],
      'text-size':             11,
      'text-font':             ['literal', ['DIN Offc Pro Medium', 'Arial Unicode MS Bold']],
      'text-anchor':           anchor,
      'text-offset':           ['literal', offset],
      'text-allow-overlap':    true,
      'text-ignore-placement': true,
    });

    add('dbg-bbox-labels', this._dbg.bboxLabels, [{
      id: 'dbg-bbox-labels-sym', type: 'symbol',
      layout: labelLayout('bottom', [0, -0.4]),
      paint: labelPaint,
    }]);

    // Rose solid: overflow re-anchor narrowed search bbox + size label (debug-only).
    add('dbg-narrow', this._dbg.narrowBbox, [{
      id: 'dbg-narrow-l', type: 'line',
      paint: { 'line-color': '#f43f5e', 'line-width': 2, 'line-opacity': 0.9 },
    }]);
    const rosePaint = { 'text-color': '#fb7185', 'text-halo-color': 'rgba(8,13,26,0.9)', 'text-halo-width': 1.5 };
    add('dbg-narrow-labels', this._dbg.narrowLabels, [{
      id: 'dbg-narrow-labels-sym', type: 'symbol',
      layout: labelLayout('top', [0, 0.4]),
      paint: rosePaint,
    }]);

    add('dbg-route-labels', this._dbg.routeLabels, [{
      id: 'dbg-route-labels-sym', type: 'symbol',
      layout: { ...labelLayout('left', [0.5, 0]), 'text-color': '#8b5cf6' },
      paint: { ...labelPaint, 'text-color': '#c084fc' },
    }]);

    // Cluster centers: hollow ring (no fill) + Cxx label
    // Deliberately NOT a filled circle to distinguish from candidate markers
    add('dbg-clusters', this._dbg.clusters, [
      {
        id: 'dbg-clusters-ring', type: 'circle',
        paint: {
          'circle-radius':         14,
          'circle-color':          'transparent',
          'circle-opacity':        0,
          'circle-stroke-width':   2.5,
          'circle-stroke-color':   '#f59e0b',
          'circle-stroke-opacity': 0.9,
        },
      },
      {
        id: 'dbg-clusters-label', type: 'symbol',
        layout: {
          'text-field':            ['concat', 'C', ['to-string', ['get', 'cid']]],
          'text-size':             10,
          'text-font':             ['literal', ['DIN Offc Pro Medium', 'Arial Unicode MS Bold']],
          'text-offset':           ['literal', [1.8, 0]],
          'text-anchor':           'left',
          'text-allow-overlap':    true,
          'text-ignore-placement': true,
        },
        paint: {
          'text-color':       '#f59e0b',
          'text-halo-color':  'rgba(8,13,26,0.9)',
          'text-halo-width':  1.2,
        },
      },
    ]);

    this._wireDebugInteractions();
  }

  /**
   * Hover → tooltip explaining what the element is; click → highlight the
   * corresponding step in the chat panel.
   */
  _wireDebugInteractions() {
    const specs = [
      { layer: 'dbg-proximity-c',    step: 'step-proximity', label: () => 'proximityアンカー（基準点）' },
      { layer: 'dbg-bboxes-l',       step: 'step-proximity', label: f => `検索範囲 bbox（${f?.properties?.label || ''}）` },
      { layer: 'dbg-eval-polys-fill',step: 'step-eval',      label: () => '評価範囲（isochrone/半径）' },
      { layer: 'dbg-grid-pts-c',     step: 'step-collect',   label: () => 'Tilequery収集グリッド（各点から半径ぶんを問い合わせ）' },
      { layer: 'dbg-search-hits-c',  step: 'step-collect',   label: f => `target候補: ${f?.properties?.name || ''}` },
      { layer: 'dbg-tq-hits-c',      step: 'step-collect',   label: f => `条件候補: ${f?.properties?.name || ''}` },
    ];
    const popup = new mapboxgl.Popup({ closeButton: false, closeOnClick: false, offset: 8, className: 'dbg-tip-popup' });
    for (const { layer, step, label } of specs) {
      if (!this.map.getLayer(layer)) continue;
      this.map.on('mouseenter', layer, () => { this.map.getCanvas().style.cursor = 'pointer'; });
      this.map.on('mousemove', layer, (e) => {
        const f = e.features?.[0];
        popup.setLngLat(e.lngLat).setHTML(`<div class="dbg-tip">${_esc(label(f))}</div>`).addTo(this.map);
      });
      this.map.on('mouseleave', layer, () => { this.map.getCanvas().style.cursor = ''; popup.remove(); });
      this.map.on('click', layer, () => this._highlightStep(step));
    }
  }

  /** Reset all debug layers to empty. */
  _clearDebugLayers() {
    if (!this._dbg) return;
    Object.keys(this._dbg).forEach(k => { this._dbg[k].features = []; });
    ['dbg-proximity','dbg-bboxes','dbg-bbox-labels','dbg-narrow','dbg-narrow-labels','dbg-eval-polys','dbg-grid','dbg-grid-pts','dbg-grid-skip','dbg-search-hits','dbg-clusters','dbg-tq-hits','dbg-route-buf','dbg-route-line','dbg-route-labels'].forEach(id => {
      try { this.map.getSource(id)?.setData({ type: 'FeatureCollection', features: [] }); } catch(_){}
    });
    // Reset any step isolation: make all debug layers visible again for the next run.
    this._isolatedStep = null;
    ['dbg-proximity-c','dbg-bboxes-l','dbg-bbox-labels-sym','dbg-narrow-l','dbg-narrow-labels-sym','dbg-grid-fill','dbg-grid-line','dbg-grid-pts-c','dbg-grid-skip-fill','dbg-grid-skip-line','dbg-search-hits-c','dbg-search-hits-l','dbg-tq-hits-c','dbg-tq-hits-l','dbg-clusters-ring','dbg-clusters-label','dbg-eval-polys-fill','dbg-eval-polys-line','dbg-route-buf-f','dbg-route-line-l','dbg-route-labels-sym'].forEach(lid => {
      try { if (this.map.getLayer(lid)) this.map.setLayoutProperty(lid, 'visibility', 'visible'); } catch(_){}
    });
    document.getElementById('mapLegend').style.display = 'none';
  }

  _dbgAddPoint(sourceId, stateKey, lng, lat, props = {}) {
    if (!this._dbg) return;
    this._dbg[stateKey].features.push({
      type: 'Feature', geometry: { type: 'Point', coordinates: _safeLL(lng, lat) }, properties: props,
    });
    try { this.map.getSource(sourceId)?.setData(this._dbg[stateKey]); } catch(_){}
    document.getElementById('mapLegend').style.display = 'block';
  }

  _dbgAddBbox(bbox) {
    if (!this._dbg || !bbox || bbox.length < 4) return;
    const [minX, minY, maxX, maxY] = bbox;
    this._dbg.bboxes.features.push({
      type: 'Feature',
      geometry: { type: 'Polygon', coordinates: [[[minX,minY],[maxX,minY],[maxX,maxY],[minX,maxY],[minX,minY]]] },
      properties: {},
    });
    try { this.map.getSource('dbg-bboxes')?.setData(this._dbg.bboxes); } catch(_){}

    // Size label at top-center of the bbox
    const midLat = (minY + maxY) / 2;
    const wm = Math.round(Math.abs(maxX - minX) * 111320 * Math.cos(midLat * Math.PI / 180));
    const hm = Math.round(Math.abs(maxY - minY) * 110540);
    const label = wm === hm ? `${wm}m` : `${wm}×${hm}m`;
    this._dbg.bboxLabels.features.push({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [(minX + maxX) / 2, maxY] },
      properties: { label },
    });
    try { this.map.getSource('dbg-bbox-labels')?.setData(this._dbg.bboxLabels); } catch(_){}
    document.getElementById('mapLegend').style.display = 'block';
  }

  /**
   * Draw the Tilequery collection grid: one radius circle per grid point + a center dot.
   * `circles` = queried points, `skipped` = points not queried (donut hole skip etc.).
   * Both are [{lng, lat, radius}], deduped by rounded coord (shared grids repeat points),
   * capped for performance/readability.
   */
  _drawGridCircles(circles, skipped) {
    if (!this._dbg) return;
    const GRID_CAP = 800;
    const build = (list) => {
      const seen = new Set();
      const circleFeatures = [];
      for (const c of (list || [])) {
        if (c?.lng == null || c?.lat == null) continue;
        const key = `${c.lng.toFixed(5)},${c.lat.toFixed(5)},${c.radius}`;
        if (seen.has(key)) continue;
        seen.add(key);
        try { circleFeatures.push(turf.circle([c.lng, c.lat], c.radius, { steps: 24, units: 'meters' })); } catch (_) {}
        if (circleFeatures.length >= GRID_CAP) break;
      }
      return circleFeatures;
    };
    const keptCircles = build(circles);
    const skipCircles = build(skipped);
    // Center dots only for queried points.
    const ptFeatures = [];
    const seenPt = new Set();
    for (const c of (circles || [])) {
      if (c?.lng == null || c?.lat == null) continue;
      const key = `${c.lng.toFixed(5)},${c.lat.toFixed(5)}`;
      if (seenPt.has(key)) continue;
      seenPt.add(key);
      ptFeatures.push({ type: 'Feature', geometry: { type: 'Point', coordinates: [c.lng, c.lat] }, properties: {} });
      if (ptFeatures.length >= GRID_CAP) break;
    }
    this._dbg.grid.features     = keptCircles;
    this._dbg.gridPts.features  = ptFeatures;
    this._dbg.gridSkip.features = skipCircles;
    console.log('[_drawGridCircles] built', { kept: keptCircles.length, skip: skipCircles.length,
      srcGrid: !!this.map.getSource('dbg-grid'), lyrFill: !!this.map.getLayer('dbg-grid-fill'),
      lyrLine: !!this.map.getLayer('dbg-grid-line'),
      visFill: this.map.getLayer('dbg-grid-fill') ? this.map.getLayoutProperty('dbg-grid-fill','visibility') : 'n/a',
      sample: keptCircles[0]?.geometry?.coordinates?.[0]?.[0] });
    try {
      this.map.getSource('dbg-grid')?.setData(this._dbg.grid);
      this.map.getSource('dbg-grid-pts')?.setData(this._dbg.gridPts);
      this.map.getSource('dbg-grid-skip')?.setData(this._dbg.gridSkip);
    } catch (e) { console.warn('[_drawGridCircles] setData error', e); }
    if (keptCircles.length || skipCircles.length) document.getElementById('mapLegend').style.display = 'block';
  }

  /** Draw the overflow re-anchor narrowed search bbox (debug-only) in rose, with a size label. */
  _drawNarrowBBox(bbox) {
    if (!this._dbg || !bbox || bbox.length < 4) return;
    const [minX, minY, maxX, maxY] = bbox;
    this._dbg.narrowBbox.features = [{
      type: 'Feature',
      geometry: { type: 'Polygon', coordinates: [[[minX,minY],[maxX,minY],[maxX,maxY],[minX,maxY],[minX,minY]]] },
      properties: {},
    }];
    const midLat = (minY + maxY) / 2;
    const wm = Math.round(Math.abs(maxX - minX) * 111320 * Math.cos(midLat * Math.PI / 180));
    const hm = Math.round(Math.abs(maxY - minY) * 110540);
    const label = `絞込 ${wm === hm ? `${wm}m` : `${wm}×${hm}m`}`;
    this._dbg.narrowLabels.features = [{
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [(minX + maxX) / 2, minY] },
      properties: { label },
    }];
    try {
      this.map.getSource('dbg-narrow')?.setData(this._dbg.narrowBbox);
      this.map.getSource('dbg-narrow-labels')?.setData(this._dbg.narrowLabels);
    } catch (_) {}
    document.getElementById('mapLegend').style.display = 'block';
  }

  /** Draw Directions API routes (primary + alternatives) + Turf buffer corridors on map. */
  _drawRouteOnMap(routesCoords, bufferMeters) {
    if (!routesCoords?.length) return;

    // Build FeatureCollections: primary route first, then alternatives
    const lineFeatures = routesCoords.map((coords, i) => ({
      type: 'Feature',
      geometry: { type: 'LineString', coordinates: coords },
      properties: { primary: i === 0, route_index: i },
    }));
    const bufFeatures = routesCoords.map((coords, i) => {
      const f = turf.buffer(turf.lineString(coords), bufferMeters, { units: 'meters' });
      f.properties = { primary: i === 0, route_index: i };
      return f;
    });

    this._dbg.routeLine.features = lineFeatures;
    this._dbg.routeBuf.features  = bufFeatures;
    try {
      this.map.getSource('dbg-route-line')?.setData(this._dbg.routeLine);
      this.map.getSource('dbg-route-buf')?.setData(this._dbg.routeBuf);
    } catch(_) {}

    // Buffer width label at midpoint of primary route
    try {
      const primaryCoords = routesCoords[0];
      if (primaryCoords && primaryCoords.length >= 2) {
        const midIdx = Math.floor(primaryCoords.length / 2);
        const [midLng, midLat] = primaryCoords[midIdx];
        // Offset label slightly above the route
        const offsetLat = midLat + (bufferMeters / 110540) * 1.3;
        this._dbg.routeLabels.features = [{
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [midLng, offsetLat] },
          properties: { label: `±${bufferMeters}m` },
        }];
        this.map.getSource('dbg-route-labels')?.setData(this._dbg.routeLabels);
      }
    } catch(_) {}

    // Fit map to all routes combined
    const allCoords = routesCoords.flat();
    const bounds = allCoords.reduce(
      (b, c) => b.extend(c),
      new mapboxgl.LngLatBounds(allCoords[0], allCoords[0])
    );
    this.map.fitBounds(bounds, { padding: 100, maxZoom: 17, duration: 1000 });
    document.getElementById('mapLegend').style.display = 'block';
  }

  // ─────────────────────────────────────────────────────────────
  // Probable area polygon
  // ─────────────────────────────────────────────────────────────

  /**
   * show_probable_area: Draw a convex hull around candidates when Claude
   * cannot commit to a single location.
   */
  showProbableArea(candidates, message) {
    this._removeProbableArea();
    if (!candidates?.length) return 'candidates が空です';

    const pts = turf.featureCollection(
      candidates.map(c => turf.point(_safeLL(c.longitude, c.latitude)))
    );

    let area;
    try {
      if (candidates.length === 1) {
        area = turf.buffer(pts.features[0], 0.08, { units: 'kilometers' });
      } else {
        const hull = turf.convex(pts);
        area = hull
          ? turf.buffer(hull, 0.05, { units: 'kilometers' })
          : turf.buffer(turf.bboxPolygon(turf.bbox(pts)), 0.05, { units: 'kilometers' });
      }
    } catch(_) {
      area = turf.bboxPolygon(turf.bbox(pts));
    }

    const centroid = turf.centroid(area);
    const label    = message || 'この辺にいると思われます';

    this.map.addSource('probable-area', { type: 'geojson', data: area });
    this.map.addLayer({
      id: 'probable-area-fill', type: 'fill', source: 'probable-area',
      paint: { 'fill-color': '#ef4444', 'fill-opacity': 0.12 },
    });
    this.map.addLayer({
      id: 'probable-area-line', type: 'line', source: 'probable-area',
      paint: { 'line-color': '#ef4444', 'line-width': 2.5, 'line-dasharray': [5, 3] },
    });
    this.map.addSource('probable-area-label-src', {
      type: 'geojson',
      data: { type: 'FeatureCollection', features: [{ ...centroid, properties: { label } }] },
    });
    this.map.addLayer({
      id: 'probable-area-label', type: 'symbol', source: 'probable-area-label-src',
      layout: {
        'text-field':            ['get', 'label'],
        'text-size':             13,
        'text-anchor':           'center',
        'text-allow-overlap':    true,
        'text-ignore-placement': true,
      },
      paint: {
        'text-color':       '#ef4444',
        'text-halo-color':  'rgba(8,13,26,0.92)',
        'text-halo-width':  2,
      },
    });

    this._probableAreaActive = true;

    const bbox = turf.bbox(area);
    this.map.fitBounds([[bbox[0], bbox[1]], [bbox[2], bbox[3]]], { padding: 80, duration: 1200 });
    document.getElementById('mapStatus').textContent = `🔴 ${label}`;

    return `エリアをポリゴンで表示しました（${candidates.length}候補を包含）`;
  }

  _removeProbableArea() {
    ['probable-area-label', 'probable-area-fill', 'probable-area-line'].forEach(id => {
      try { this.map.removeLayer(id); } catch(_) {}
    });
    ['probable-area', 'probable-area-label-src'].forEach(id => {
      try { this.map.removeSource(id); } catch(_) {}
    });
    this._probableAreaActive = false;
  }

  /** Show a popup with layer metadata (tool, turn, params). */
  _showLayerPopup(lngLat, meta) {
    const toolLabel = LANG[this._lang]?.tools?.[meta.tool] || meta.tool;
    new mapboxgl.Popup({ closeButton: true, className: 'layer-info-popup', maxWidth: '240px' })
      .setLngLat(lngLat)
      .setHTML(
        `<div class="layer-popup-tool">${_esc(toolLabel)}</div>` +
        `<div class="layer-popup-turn">ターン ${meta.turn ?? '-'}</div>` +
        (meta.params ? `<div class="layer-popup-params">${_esc(meta.params)}</div>` : '')
      )
      .addTo(this.map);
  }

  /**
   * Draw a filled circle showing the Tilequery scan radius. Accumulates with generation tracking.
   * @param {string} color - 'amber' (single-point Tilequery) or 'cyan' (grid circles)
   * @param {object|null} meta - { tool, turn, params } for click popup
   */
  _drawScanCircle(lat, lng, radiusMeters, color = 'amber', meta = null) {
    const idx    = this._mapLayerRegistry.length;
    const p      = `scan-${idx}`;
    const center = turf.point([lng, lat]);
    const circleGeom = turf.circle(center, radiusMeters / 1000, { units: 'kilometers', steps: 64 });
    const circle = {
      ...circleGeom,
      properties: meta || {},
    };

    const fillColor = color === 'cyan' ? '#06b6d4' : '#f59e0b';
    const lineColor = color === 'cyan' ? '#22d3ee' : '#f59e0b';
    const dotColor  = color === 'cyan' ? '#06b6d4' : '#f59e0b';

    this.map.addSource(`${p}-poly`, { type: 'geojson', data: circle });
    this.map.addLayer({ id: `${p}-fill`, type: 'fill', source: `${p}-poly`,
      paint: { 'fill-color': fillColor, 'fill-opacity': 0.08 } });
    this.map.addLayer({ id: `${p}-line`, type: 'line', source: `${p}-poly`,
      paint: { 'line-color': lineColor, 'line-width': 1.5, 'line-dasharray': [3, 2] } });

    if (meta) {
      this.map.on('click', `${p}-fill`, (e) => this._showLayerPopup(e.lngLat, meta));
      this.map.on('mouseenter', `${p}-fill`, () => { this.map.getCanvas().style.cursor = 'pointer'; });
      this.map.on('mouseleave', `${p}-fill`, () => { this.map.getCanvas().style.cursor = ''; });
    }

    this.map.addSource(`${p}-ctr`, { type: 'geojson', data: {
      type: 'FeatureCollection',
      features: [{ type: 'Feature', geometry: { type: 'Point', coordinates: [lng, lat] }, properties: {} }],
    }});
    this.map.addLayer({ id: `${p}-dot`, type: 'circle', source: `${p}-ctr`,
      paint: { 'circle-radius': 4, 'circle-color': dotColor, 'circle-opacity': 0.9,
               'circle-stroke-width': 2, 'circle-stroke-color': '#fff' } });

    const degsNorth = radiusMeters / 110540;
    this.map.addSource(`${p}-lbl`, { type: 'geojson', data: {
      type: 'FeatureCollection',
      features: [{ type: 'Feature',
        geometry: { type: 'Point', coordinates: [lng, lat + degsNorth] },
        properties: { label: `r=${radiusMeters}m` } }],
    }});
    this.map.addLayer({ id: `${p}-sym`, type: 'symbol', source: `${p}-lbl`,
      layout: { 'text-field': ['get', 'label'], 'text-size': 11, 'text-anchor': 'bottom',
                'text-offset': ['literal', [0, -0.3]],
                'text-allow-overlap': true, 'text-ignore-placement': true },
      paint: { 'text-color': lineColor, 'text-halo-color': 'rgba(8,13,26,0.9)', 'text-halo-width': 1.5 } });

    this._mapLayerRegistry.push({
      layers:  [{ id: `${p}-fill`, type: 'fill' }, { id: `${p}-line`, type: 'line' },
                { id: `${p}-dot`,  type: 'circle' }, { id: `${p}-sym`, type: 'symbol' }],
      sources: [`${p}-poly`, `${p}-ctr`, `${p}-lbl`],
      gen:     this._mapGen,
    });
  }

  /** Gray-out a single layer (called when it ages one generation). */
  _grayOutLayer(id) {
    const layer = this.map.getLayer(id);
    if (!layer) return;
    try {
      switch (layer.type) {
        case 'fill':
          this.map.setPaintProperty(id, 'fill-color',   '#6b7280');
          this.map.setPaintProperty(id, 'fill-opacity',  0.06);
          break;
        case 'line':
          this.map.setPaintProperty(id, 'line-color',   '#6b7280');
          this.map.setPaintProperty(id, 'line-opacity',  0.35);
          break;
        case 'circle':
          this.map.setPaintProperty(id, 'circle-color',        '#6b7280');
          this.map.setPaintProperty(id, 'circle-opacity',       0.4);
          this.map.setPaintProperty(id, 'circle-stroke-color', '#4b5563');
          break;
        case 'symbol':
          this.map.setPaintProperty(id, 'text-color',      '#6b7280');
          this.map.setPaintProperty(id, 'text-halo-color', 'rgba(8,13,26,0.5)');
          break;
      }
    } catch (_) {}
  }

  /**
   * Called when the user sends a new message.
   * Gen-1 layers → gray out. Gen-2+ layers → remove.
   */
  _advanceMapGen() {
    this._mapGen++;
    const keep = [];
    this._mapLayerRegistry.forEach(entry => {
      const age = this._mapGen - entry.gen;
      if (age === 1) {
        // gray out
        entry.layers.forEach(({ id }) => this._grayOutLayer(id));
        keep.push(entry);
      } else if (age >= 2) {
        // remove
        entry.layers.forEach(({ id }) => { try { this.map.removeLayer(id);  } catch (_) {} });
        entry.sources.forEach(id       => { try { this.map.removeSource(id); } catch (_) {} });
      } else {
        keep.push(entry);
      }
    });
    this._mapLayerRegistry = keep;
  }

  /** Remove all tracked map layers (used by clearMapElements / resetChat). */
  _clearMapLayers() {
    this._mapLayerRegistry.forEach(({ layers, sources }) => {
      layers.forEach(({ id }) => { try { this.map.removeLayer(id);  } catch (_) {} });
      sources.forEach(id     => { try { this.map.removeSource(id); } catch (_) {} });
    });
    this._mapLayerRegistry = [];
    this._mapGen = 0;
  }

  // ═══════════════════════════════════════════════════════════════
  // JS-Driven Entry Point (replaces agentic Claude loop)
  // ═══════════════════════════════════════════════════════════════

  /**
   * Delegate to QueryEngine (JS-driven architecture).
   * @param {string} userText
   * @param {{skipL0?: boolean}} [opts] - skipL0: 検索ボックス経由（会話エージェント無し・L1-2直行）
   */
  async processUserMessage(userText, opts = {}) {
    this._resetFlowState();
    this._lastQuery = userText; // captured for ground-truth feedback rows
    if (this._mapActive()) this.map.flyTo({ zoom: 10, duration: 900, essential: true }); // 地図OFF時はスキップ
    await this.queryEngine.run(userText, opts);
  }

  // ═══════════════════════════════════════════════════════════════
  // UI Helpers
  // ═══════════════════════════════════════════════════════════════

  /** 話者カテゴリ（'user'|'l0'|'proc'|'error'）に応じたラベルテキスト。 */
  _agentLabelText(category) {
    const t = LANG[this._lang];
    return { user: t.roleUser, l0: t.roleL0, proc: t.roleProcessing, error: t.roleError }[category] || '';
  }

  /** LINE風グルーピング：直前と同じ話者カテゴリなら省略、違えば表示して更新。
   *  wrapper（.message要素）の先頭にラベルdivを挿入する（category未指定なら何もしない）。 */
  _appendAgentLabel(wrapper, category) {
    if (!category) return;
    const show = category !== this._lastAgentCategory;
    this._lastAgentCategory = category;
    if (!show) return;
    const lbl = document.createElement('div');
    lbl.className = `msg-label msg-label-${category}`;
    lbl.textContent = this._agentLabelText(category);
    wrapper.insertBefore(lbl, wrapper.firstChild);
  }

  /**
   * Append a message bubble to the chat panel.
   *
   * @param {'user'|'assistant'|'thinking-msg'|'tool-status'|'error'} role
   * @param {string} text
   */
  /** チャット内「考えています…」タイピング吹き出し（送信〜最初の応答の間の“間”を埋める）。 */
  _showTypingIndicator(label) {
    this._hideTypingIndicator(); // 重複防止（タイマーもクリア）
    const container = document.getElementById('chatMessages');
    if (!container) return;
    const wrapper = document.createElement('div');
    wrapper.className = 'message assistant typing-indicator';
    wrapper.id = 'typingIndicator';
    const lbl = document.createElement('div');
    lbl.className = 'msg-label';
    lbl.textContent = LANG[this._lang].roleAssistant;
    const bubble = document.createElement('div');
    bubble.className = 'message-bubble';
    bubble.innerHTML =
      `<span class="typing-text">${label || LANG[this._lang].thinking}</span>` +
      `<span class="typing-dots"><span></span><span></span><span></span></span>` +
      `<span class="typing-elapsed" id="typingElapsed"></span>`; // 経過秒（カウントアップ・正直な安心表示）
    wrapper.appendChild(lbl); wrapper.appendChild(bubble);
    container.appendChild(wrapper);
    container.scrollTop = container.scrollHeight;
    this._pinCancelToBottom(); // 考え中の下にキャンセルを維持
    // 経過秒を毎秒更新（残りカウントダウンは不確実なので出さない）
    const t0 = Date.now();
    const en = this._lang === 'en';
    const elEl = document.getElementById('typingElapsed');
    const tick = () => { if (elEl) elEl.textContent = ` ${Math.round((Date.now() - t0) / 1000)}${en ? 's' : '秒'}`; };
    tick();
    this._typingTimer = setInterval(tick, 1000);
  }
  _hideTypingIndicator() {
    if (this._typingTimer) { clearInterval(this._typingTimer); this._typingTimer = null; }
    document.getElementById('typingIndicator')?.remove();
  }
  /** L0確度コメント用プレースホルダー。汎用の「考え中」(#typingIndicator)とは完全に別id
   *  (#l0PendingBubble)にすることで、addMessage内の汎用hideや処理ビューOFF時のフィードバック
   *  プロンプト(addMessage経由)に巻き込まれて消えないようにする。以後の照合用tokenを返す
   *  (次クエリが新しいプレースホルダーを出した後に、前クエリのdescribeResultsが遅れて解決しても
   *  誤って新しい方を上書きしないため)。 */
  _showL0TypingPlaceholder() {
    document.getElementById('l0PendingBubble')?.remove();
    const container = document.getElementById('chatMessages');
    if (!container) return null;
    const token = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const wrapper = document.createElement('div');
    wrapper.className = 'message l0 typing-indicator';
    wrapper.id = 'l0PendingBubble';
    wrapper.dataset.l0Token = token;
    const lbl = document.createElement('div');
    lbl.className = 'msg-label';
    lbl.textContent = LANG[this._lang].roleL0;
    const bubble = document.createElement('div');
    bubble.className = 'message-bubble';
    bubble.innerHTML = `<span class="typing-dots"><span></span><span></span><span></span></span>`;
    wrapper.appendChild(lbl); wrapper.appendChild(bubble);
    container.appendChild(wrapper);
    container.scrollTop = container.scrollHeight;
    return token;
  }
  /** L0確度コメント用プレースホルダーを同じ位置で実文言に差し替える。token不一致(既に別クエリの
   *  プレースホルダーに置き換わっている等)なら触らず、通常のaddMessageにフォールバック。 */
  _resolveL0Typing(text, token) {
    const wrapper = document.getElementById('l0PendingBubble');
    const isOurs = wrapper && (!token || wrapper.dataset.l0Token === token);
    if (!isOurs) { this.addMessage('l0', text); return; }
    wrapper.removeAttribute('id');
    wrapper.classList.remove('typing-indicator');
    this._lastAgentCategory = 'l0';
    const bubble = wrapper.querySelector('.message-bubble');
    if (bubble) bubble.innerHTML = _formatMsg(text);
    const container = document.getElementById('chatMessages');
    if (container) container.scrollTop = container.scrollHeight;
  }

  addMessage(role, text, opts = {}) {
    this._hideTypingIndicator(); // 実メッセージが出る＝考え中を消す
    const container = document.getElementById('chatMessages');

    // ロール→話者カテゴリ（会話エージェント/処理エージェント/エラー/user）。LINE風グルーピングは
    // _appendAgentLabel が担当（連続する同カテゴリはラベル省略）。'assistant'/'thinking-msg'は
    // 実質未使用のレガシーロールのため未マッピング（ラベル無し・従来通り）。
    const categoryByRole = {
      user: 'user', l0: 'l0', 'proc-note': 'proc', 'tool-status': 'proc', debug: 'proc', error: 'error',
    };

    const wrapper = document.createElement('div');
    wrapper.className = `message ${role}`;
    this._appendAgentLabel(wrapper, categoryByRole[role]);

    const bubble = document.createElement('div');
    bubble.className = 'message-bubble';
    bubble.innerHTML = _formatMsg(text);
    wrapper.appendChild(bubble);

    // 緑の「やり直す」ボタン（エラー時など、同じクエリを再実行）
    if (opts.retry) {
      const btn = document.createElement('button');
      btn.className = 'btn-retry';
      btn.textContent = LANG[this._lang].retryBtn;
      btn.onclick = () => this._execQuery(opts.retry);
      wrapper.appendChild(btn);
    }

    // 任意アクションボタン（例：デバッグの QuerySchema JSON モーダル表示）
    if (Array.isArray(opts.actions)) {
      for (const a of opts.actions) {
        const btn = document.createElement('button');
        btn.className = 'btn-action';
        btn.style.cssText = 'cursor:pointer;margin-top:8px;background:#3a3f4b;color:#fff;border:0;border-radius:6px;padding:6px 12px;font-size:.9em';
        btn.textContent = a.label;
        btn.onclick = a.onClick;
        wrapper.appendChild(btn);
      }
    }

    container.appendChild(wrapper);
    container.scrollTop = container.scrollHeight;
    this._pinCancelToBottom(); // キャンセル吹き出しを最下部に維持
  }

  /** [デバッグ] 生成された QuerySchema を JSON でモーダル表示＋クリップボードコピー。 */
  _showSchemaModal(schema) {
    const json = JSON.stringify(schema ?? {}, null, 2);
    const en = this._lang === 'en';
    let overlay = document.getElementById('schemaModal');
    if (!overlay) {
      overlay = document.createElement('div');
      overlay.id = 'schemaModal';
      overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.55);display:none;align-items:center;justify-content:center;z-index:9999;padding:24px';
      const card = document.createElement('div');
      card.style.cssText = 'background:#1b1f27;color:#e6e6e6;border:1px solid #333;border-radius:10px;max-width:760px;width:100%;max-height:80vh;display:flex;flex-direction:column;box-shadow:0 12px 40px rgba(0,0,0,.5)';
      const head = document.createElement('div');
      head.style.cssText = 'display:flex;align-items:center;justify-content:space-between;padding:12px 16px;border-bottom:1px solid #333;gap:12px';
      const title = document.createElement('div');
      title.style.cssText = 'font-weight:600';
      title.textContent = 'QuerySchema (JSON)';
      const btns = document.createElement('div');
      btns.style.cssText = 'display:flex;gap:8px;flex:none';
      const copyBtn = document.createElement('button');
      copyBtn.style.cssText = 'cursor:pointer;background:#2b6cb0;color:#fff;border:0;border-radius:6px;padding:6px 12px';
      const closeBtn = document.createElement('button');
      closeBtn.style.cssText = 'cursor:pointer;background:#3a3f4b;color:#fff;border:0;border-radius:6px;padding:6px 12px';
      btns.append(copyBtn, closeBtn);
      head.append(title, btns);
      const pre = document.createElement('pre');
      pre.style.cssText = 'margin:0;padding:16px;overflow:auto;font-size:12.5px;line-height:1.5;white-space:pre;flex:1;font-family:ui-monospace,SFMono-Regular,Menlo,monospace';
      card.append(head, pre);
      overlay.appendChild(card);
      document.body.appendChild(overlay);
      const close = () => { overlay.style.display = 'none'; };
      closeBtn.onclick = close;
      overlay.addEventListener('click', e => { if (e.target === overlay) close(); });
      document.addEventListener('keydown', e => { if (e.key === 'Escape' && overlay.style.display === 'flex') close(); });
      overlay._pre = pre; overlay._copyBtn = copyBtn; overlay._closeBtn = closeBtn;
    }
    overlay._closeBtn.textContent = en ? 'Close' : '閉じる';
    overlay._pre.textContent = json;
    const copyBtn = overlay._copyBtn;
    const rest = () => { copyBtn.textContent = en ? '📋 Copy' : '📋 コピー'; };
    rest();
    copyBtn.onclick = async () => {
      try {
        await navigator.clipboard.writeText(json);
        copyBtn.textContent = en ? '✓ Copied' : '✓ コピーしました';
      } catch {
        const r = document.createRange(); r.selectNodeContents(overlay._pre);
        const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(r);
        copyBtn.textContent = en ? '⚠ Select + Ctrl/⌘C' : '⚠ 選択して Ctrl/⌘C';
      }
      setTimeout(rest, 1600);
    };
    overlay.style.display = 'flex';
  }

  /** Render the hint request panel in chat and wait for operator input.
   *  自由入力は本体の入力欄に統合（_pendingInputResolver 経由）。パネルには提案ボタンとスキップのみ。 */
  _showHintPanel(claudeMessage, onResponse, suggestions) {
    const container = document.getElementById('chatMessages');
    const uid = `hint-${Date.now()}`;

    const ht = LANG[this._lang];
    // [L3] agent suggestion buttons (differentiating landmarks). Each is an object
    // { text, landmark, items } carrying its resolved poi_label items (no re-query).
    const sugList = Array.isArray(suggestions) ? suggestions.filter(s => s && s.text) : [];
    const sugTitle = this._lang === 'en' ? '💡 Agent suggestions' : '💡 エージェントからの提案';
    const sugHTML = sugList.length
      ? `<div class="hint-suggest-title">${sugTitle}</div><div class="hint-suggest" id="${uid}-sug">` +
        sugList.map((s, i) => `<button class="choice-btn hint-suggest-btn" data-i="${i}">${i + 1}. ${_esc(s.text)}</button>`).join('') +
        `</div>`
      : '';
    const wrapper = document.createElement('div');
    wrapper.className = 'message hint-request';
    // 「💭 追加情報のお願い（n回）」は話者ラベル位置から本文先頭行へ移設（情報を失わない）。
    // 話者ラベル自体は「処理エージェント」で統一する。
    wrapper.innerHTML = `
      <div class="hint-bubble">
        <div class="hint-title">${ht.hintTitle(this.config.HINT_EXTRA_TURNS)}</div>
        ${sugHTML}
        <div class="hint-actions">
          <button class="hint-skip-btn" id="${uid}-skip">${ht.hintSkip}</button>
        </div>
      </div>
    `;
    this._appendAgentLabel(wrapper, 'proc');
    container.appendChild(wrapper);
    container.scrollTop = container.scrollHeight;

    const disableAll = () => wrapper.querySelectorAll('.hint-suggest-btn, .hint-skip-btn')
      .forEach(b => { b.disabled = true; });

    // 回答が来たら待ちを解除し、送信ボタンを処理中(■)へ戻してから onResponse を呼ぶ
    // （回答待ち中は _setProcessing(false) で➤にしているため、resolve時に必ず■へ戻す）。
    const settle = (value) => {
      this._pendingInputResolver = null;
      disableAll();
      this._setProcessing(true);
      onResponse(value);
    };

    // 自由入力は本体の入力欄で受ける。回答待ち中は「送信＝この回答を送る」なので送信ボタンを
    // ➤ に戻す（■のままだと押下がキャンセル扱いになり、回答を送信する手段が無くなる）。
    // 番号（提案ボタンの番号）ならJSの決定的な処理で選ぶ。それ以外は今までどおり自由記述ヒント。
    this._pendingInputResolver = (text) => {
      const idx = sugList.length ? this._parseChoiceSelection(text, sugList.length) : null;
      settle(idx != null ? sugList[idx] : text);
    };
    this._setProcessing(false);
    const mainInput = document.getElementById('chatInput');
    if (mainInput) { mainInput.disabled = false; mainInput.focus(); }

    // Suggestion click = submit that suggestion object.
    if (sugList.length) {
      wrapper.querySelectorAll('.hint-suggest-btn').forEach(btn => {
        btn.addEventListener('click', () => {
          const s = sugList[+btn.dataset.i];
          this.addMessage('user', s.text);
          settle(s); // resolve with the suggestion object (carries resolved items)
        });
      });
    }

    document.getElementById(`${uid}-skip`).addEventListener('click', () => {
      wrapper.querySelector('.hint-bubble').style.opacity = '0.5';
      settle(null);
    });
  }

  _resetFlowState() {
    this._flowState = { completed: [], loopStarted: false, loopCompleted: [] };
  }

  // ─────────────────────────────────────────────────────────────
  // Choice panel
  // ─────────────────────────────────────────────────────────────

  /**
   * Show choice buttons in chat and wait for operator selection.
   * Returns the selected choice string as the tool result.
   */
  _showChoicePanel(question, choices) {
    return new Promise(resolve => {
      this._choiceResolve = resolve; // 停止/クリア時に解放できるよう保持
      const container = document.getElementById('chatMessages');
      const uid = `choice-${Date.now()}`;

      const wrapper = document.createElement('div');
      wrapper.className = 'message choice-request';
      wrapper.innerHTML = `
        <div class="choice-bubble">
          <div class="choice-buttons" id="${uid}-btns">
            ${choices.map((c, i) =>
              `<button class="choice-btn" id="${uid}-btn-${i}">${i + 1}. ${_esc(c)}</button>`
            ).join('')}
          </div>
        </div>
      `;
      this._appendAgentLabel(wrapper, 'proc');
      container.appendChild(wrapper);
      container.scrollTop = container.scrollHeight;

      // 選択確定（ボタンクリック／番号入力どちらの経路からも呼ぶ）。fromClick=trueの時だけ
      // ここで自分のuserバブルを出す（番号入力は _handleSend が既に入力テキストを表示済み）。
      const finalize = (i, fromClick) => {
        choices.forEach((_, j) => {
          const btn = document.getElementById(`${uid}-btn-${j}`);
          if (btn) { btn.disabled = true; btn.classList.toggle('choice-btn-selected', j === i); }
        });
        if (fromClick) this.addMessage('user', choices[i]);
        this._choiceResolve = null;
        this._pendingInputResolver = null;
        // Return the RAW choice string (QueryEngine matches it by index).
        // (Old agentic loop used a "選択: " prefix; that broke index matching.)
        resolve(choices[i]);
      };

      choices.forEach((choice, i) => {
        document.getElementById(`${uid}-btn-${i}`).addEventListener('click', () => finalize(i, true));
      });

      // 本体入力欄からの番号入力にも対応（ボタンは残したまま・番号は決定的なJS処理）。
      const handleTyped = (text) => {
        // text==null は停止/クリア時の _resolvePendingWaits シグナル。ここでは何もしない
        // （直後に _choiceResolve(null) が呼ばれ、そちらが待ちの終了を処理する）。
        if (text == null) return;
        const idx = this._parseChoiceSelection(text, choices.length);
        if (idx != null) { finalize(idx, false); return; }
        this.addMessage('l0', LANG[this._lang].pickNumberHint);
        this._pendingInputResolver = handleTyped; // 待ちを継続
        const mi = document.getElementById('chatInput');
        if (mi) { mi.disabled = false; mi.focus(); }
      };
      this._pendingInputResolver = handleTyped;
      const mainInput = document.getElementById('chatInput');
      if (mainInput) { mainInput.disabled = false; mainInput.focus(); }
    });
  }

  _toggleLanguage() {
    this._lang = this._lang === 'ja' ? 'en' : 'ja';
    this._applyLanguage(this._lang);
  }

  _applyLanguage(lang) {
    const t = LANG[lang];
    if (!t) return;

    // Toggle button — shows current language
    const sBtn = document.getElementById('settingsLangBtn');
    if (sBtn) sBtn.textContent = t.langBtn;

    // App title
    const titleEl = document.getElementById('app-title');
    if (titleEl) titleEl.textContent = t.appTitle;

    // Textarea placeholder
    const input = document.getElementById('chatInput');
    if (input) input.placeholder = t.placeholder;

    // Search box (bypasses L0 → L1-2 direct)
    const sbInput = document.getElementById('searchboxInput');
    if (sbInput) sbInput.placeholder = t.searchboxPlaceholder;
    const sbBtn = document.getElementById('searchboxBtn');
    if (sbBtn) { sbBtn.textContent = t.searchBtn; sbBtn.title = t.searchBtn; }

    // Clear chat button
    const clearBtn = document.getElementById('clearChatBtn');
    if (clearBtn) clearBtn.textContent = t.clearChat;

    // Debug toggle button (respect current state)
    const dbgBtn = document.getElementById('debugToggleBtn');
    if (dbgBtn) dbgBtn.textContent = this._debugMode ? t.debugOn : t.debugOff;

    // Map toggle button (respect current state)
    const mapBtn = document.getElementById('mapToggleBtn');
    if (mapBtn) mapBtn.textContent = this._mapOff ? t.mapShow : t.mapHide;
    const procViewBtn = document.getElementById('processingViewToggleBtn');
    if (procViewBtn) procViewBtn.textContent = this._processingViewOff ? t.procViewOff : t.procViewOn;

    const voiceBtn = document.getElementById('voiceToggleBtn');
    if (voiceBtn) voiceBtn.textContent = this._voiceOn ? t.voiceOn : t.voiceOff;
    // （キャンセルボタンは処理中に動的生成する吹き出しなのでここでは扱わない）

    // Examples label
    const exLabel = document.getElementById('examples-label');
    if (exLabel) exLabel.textContent = t.examplesLabel;

    // Example chips: show correct language text + update data-q
    document.querySelectorAll('.example-chip').forEach(chip => {
      const q = chip.dataset[`q${lang.charAt(0).toUpperCase() + lang.slice(1)}`] || chip.dataset.q;
      if (q) chip.dataset.q = q;
      chip.querySelector('.chip-text-ja').style.display = lang === 'ja' ? '' : 'none';
      chip.querySelector('.chip-text-en').style.display = lang === 'en' ? '' : 'none';
    });

    // Settings modal (all sections)
    const st = t.settings;
    if (st) {
      const setText = (id, v) => { const e = document.getElementById(id); if (e && v != null) e.textContent = v; };
      // subtitles that contain a trailing hint <span>: set only the leading text node
      const setLead = (id, v) => { const e = document.getElementById(id); if (e && e.firstChild && v != null) e.firstChild.nodeValue = v + ' '; };
      setText('set-title', st.title);
      setText('set-lang-title', st.langTitle);
      setText('set-lang-row', st.langRow);
      setText('set-model-title', st.modelTitle);
      setText('set-l1c-label', st.l1confirm);
      setText('set-l1-label', st.l1);
      setText('set-l1_3-label', st.l1_3);
      setText('set-l2_1-label', st.l2_1);
      setText('set-l2_2-label', st.l2_2);
      setText('set-l3-label', st.l3);
      setText('set-l1c-why', st.l1cWhy);
      setText('set-l1-why', st.l1Why);
      setText('set-l1_3-why', st.l1_3Why);
      setText('set-l2_1-why', st.l2_1Why);
      setText('set-l2_2-why', st.l2_2Why);
      setText('set-l3-why', st.l3Why);
      setLead('set-l2null-title', st.l2nullTitle);   setText('set-l2null-hint', st.l2nullHint);
      setText('set-l2null-row', st.l2nullRow);
      setText('set-l2null-inc', st.l2nullInclude);
      setText('set-l2null-exc', st.l2nullExclude);
      setLead('set-maxcond-title', st.maxcondTitle); setText('set-maxcond-hint', st.maxcondHint);
      setText('set-maxcond-row', st.maxcondRow);
      setLead('set-weight-title', st.weightTitle);   setText('set-weight-hint', st.weightHint);
      setText('set-wrel-label', st.wRel);
      setText('set-wcond-label', st.wCond);
      setText('set-wanchor-label', st.wAnchor);
      setLead('set-concl-title', st.conclTitle);     setText('set-concl-hint', st.conclHint);
      setText('set-dec-cautious', st.decCautious);
      setText('set-dec-decisive', st.decDecisive);
      // 言い切り度の値ラベル（例: 「言い切り度 100%」）も言語に追従
      const dv = document.getElementById('decisivenessVal');
      if (dv && st.decLabel) dv.textContent = `${st.decLabel} ${Math.round((this.config.SCORE_DECISIVENESS ?? 1) * 100)}%`;
      setText('set-score-note', st.scoreNote);
      // tabs
      setText('set-tab-basic', st.tabBasic);
      setText('set-tab-score', st.tabScore);
      setText('set-tab-judge', st.tabJudge);
      // 判定方式 tab
      setLead('set-judge-title', st.judgeTitle);     setText('set-judge-hint', st.judgeHint);
      setText('set-samebuilding-row', st.sameBuildingRow);
      setText('set-floors-row', st.floorsRow);
      setText('set-sb-hard', st.hardOpt); setText('set-sb-soft', st.softOpt);
      setText('set-fl-hard', st.hardOpt); setText('set-fl-soft', st.softOpt);
      setText('set-judge-note', st.judgeNote);
      setText('settingsResetBtn', st.resetBtn);
      setText('settingsCloseBtn', st.closeBtn);
      setText('settingsBtn', st.settingsBtn); // ヘッダーの設定ボタン（英語/日本語）
    }
    this._markRecommendedModels?.(); // 「（推奨）」/「(Recommended)」を現在の言語で付け直す

    // Update welcome message if conversation hasn't started yet
    const hasUserMsg = document.querySelectorAll('#chatMessages .message.user').length > 0;
    if (!hasUserMsg) {
      const firstBubble = document.querySelector('#chatMessages .message.l0 .message-bubble');
      if (firstBubble) firstBubble.innerHTML = _formatMsg(t.welcome);
    }

    // Map language
    try { this.map.setLanguage(lang); } catch(_) {}

    // Map status
    const mapStatus = document.getElementById('mapStatus');
    if (mapStatus && mapStatus.textContent === LANG[lang === 'ja' ? 'en' : 'ja'].mapReady) {
      mapStatus.textContent = t.mapReady;
    }
  }

  _showThinking(text) {
    const el = document.getElementById('thinkingDisplay');
    el.style.display = 'flex';
    el.style.flexDirection = 'column';
    // Always start collapsed
    document.getElementById('thinkingLog').style.display  = 'none';
    document.getElementById('thinkingToggleBtn').textContent = '▲';
    document.getElementById('thinkingSteps').innerHTML = '';
    this._updateThinking(text);
  }

  _updateThinking(text) {
    document.getElementById('thinkingStatus').textContent = text;
  }

  /** Add a step to the thinking panel. Returns the element so timing can be appended later. */
  _addThinkingStep(text) {
    const steps = document.getElementById('thinkingSteps');
    const step  = document.createElement('div');
    step.className   = 'thinking-step pending';
    step.textContent = text;
    steps.appendChild(step);
    return step;
  }

  /** Update an existing thinking step with elapsed time and mark it done. */
  _resolveThinkingStep(el, elapsedSec) {
    if (!el) return;
    el.textContent = el.textContent + ` (${elapsedSec}s)`;
    el.classList.remove('pending');
  }

  _hideThinking() {
    const el = document.getElementById('thinkingDisplay');
    el.style.display = 'none';
    // Collapse log on hide so next time starts fresh
    document.getElementById('thinkingLog').style.display = 'none';
    document.getElementById('thinkingToggleBtn').textContent = '▲';
  }
}

// ═══════════════════════════════════════════════════════════════
// Tool status labels (displayed in thinking indicator)
// ═══════════════════════════════════════════════════════════════

// Tool labels are now in LANG[lang].tools — use getToolLabel(name) instead of TOOL_LABELS
function getToolLabel(name, lang = 'ja') {
  return (LANG[lang]?.tools?.[name]) || name;
}

// ═══════════════════════════════════════════════════════════════
// Utility Functions
// ═══════════════════════════════════════════════════════════════

/**
 * Guard against swapped lat/lng (Claude occasionally passes [lat,lng] order).
 * In Japan: longitude ≈ 139, latitude ≈ 35.
 * If |lat| > 90 and |lng| <= 90, the values are swapped → correct them.
 */
function _safeLL(lng, lat) {
  if (Math.abs(lat) > 90 && Math.abs(lng) <= 90) {
    if (CONFIG.DEBUG) console.warn(`[safeLL] lat/lng swapped detected, correcting: [${lng},${lat}] → [${lat},${lng}]`);
    return [lat, lng];
  }
  return [lng, lat];
}

// ================================================================
// Language definitions
// ================================================================
const LANG = {
  ja: {
    appTitle:      'ジオネーター',
    langBtn:       '🌐 Switch to EN',
    placeholder:   '場所を入力… (Enter×2で送信)',
    searchboxPlaceholder: '場所を直接検索… (Enter×2で送信)',
    searchBtn:     '検索',
    clearChat:     'チャットをクリア',
    debugOff:      '🔍 デバッグ OFF',
    debugOn:       '🔍 デバッグ ON',
    mapHide:       '🗺 地図表示OFF',
    mapShow:       '🗺 地図表示ON',
    procViewOn:    '🔧 処理ビュー ON',
    procViewOff:   '🔧 処理ビュー OFF',
    voiceOn:       '🔊 音声読み上げ ON',
    voiceOff:      '🔊 音声読み上げ OFF',
    staticMapCap:  '上位5件まで表示',
    staticMapAlt:  '検索結果の地図（上位5件）',
    staticMapLoading: '地図を読み込み中…',
    staticMapError:   '地図を読み込めませんでした',
    thinking:      '考えています',
    examplesLabel: '入力例',
    mapReady:      '地図の準備ができました',
    mapLoading:    '地図を読み込み中…',
    welcome: 'こんにちは、ジオネーターです！どこを探しますか？',
    // Chat role labels
    roleUser:      'オペレーター',
    roleAssistant: 'AI エージェント',
    roleL0:        '会話エージェント',
    roleProcessing:'処理エージェント',
    roleThinking:  'AI 思考',
    roleError:     'エラー',
    roleDebug:     'デバッグ停止',
    roleHint:      '💭 追加情報のお願い',
    // Priority labels
    priorityLabels:   ['最有力候補', '次有力候補', '第3候補', '第4候補', '第5候補'],
    priorityBadges:   ['⭐ 最有力候補', '🔵 次有力候補', '⚪'],
    probableArea:     'この辺にいると思われます',
    // Hint panel
    hintTitle:        (n) => `💭 追加情報のお願い（${n}回追加検索）`,
    hintPlaceholder:  '分かる範囲でお答えください...',
    hintSubmit:       '▶ この情報で続ける',
    hintSkip:         'スキップ（このまま続ける）',
    hintDone:         '✓ 続行中',
    pickNumberHint:   '番号（例: 1）か「最初」「真ん中」「最後」などでお答えください。ボタンをクリックしてもOKです。',
    feedbackPrompt:   'ここまでの結果でどうしますか？番号か言葉でお答えください。',
    // Processing
    connecting:       'Claude APIに接続中…',
    pausedHint:       '⏸ 追加情報を待っています...',
    retryBtn:         '🔄 やり直す',
    cancelBtn:        'キャンセルする',
    cancelled:        'キャンセルしました。',
    errGeneric:       'エラーが発生しました。もう一度お試しください。',
    errNetwork:       '通信エラーが発生しました。ネットワークを確認してもう一度お試しください。',
    errTimeout:       '応答がタイムアウトしました。もう一度お試しください。',
    errRateLimit:     'リクエストが集中しています（レート制限）。少し待ってからやり直してください。',
    errCancelled:     'キャンセルされました。',
    capWarnHead:      '⚠ 一部のデータ取得が上限に達し、候補が抜けている可能性があります：',
    capTQ:            n => `・Tilequery が上限(${n}回)に到達（設定で引き上げ可）`,
    capSB:            n => `・Search Box が上限(${n}回)に到達（設定で引き上げ可）`,
    capISO:           n => `・Isochrone が上限(${n}回)に到達（設定で引き上げ可）`,
    debugPaused:      (s) => `⏸ デバッグ一時停止 — ${s}を確認してから「次のステップへ」をクリック`,
    debugNext:        '▶ 次のステップへ',
    debugDone:        '✓ 続行',
    confirmed:        '確定',
    // Tool labels
    tools: {
      get_midpoint_area:               '🗺  中間領域を計算中',
      search_nearby_poi:               '🔍 POIを検索中',
      scan_street_features:            '📡 周辺施設をスキャン中',
      draw_search_boundary:            '📐 検索範囲を描画中',
      add_candidate_markers:           '📌 候補ピンを追加中',
      clear_map_elements:              '🧹 マップをクリア中',
      finalize_location_marker:        '✅ 確定地点をマーク中',
      get_facing_road:                 '🛣  面している道路を判定中',
      get_route_pois:                  '🗺  経路沿いのPOIを判定中',
      scan_natural_features:           '🌿 自然地物をスキャン中',
      show_probable_area:              '🔴 候補エリアを表示中',

      evaluate_distance:               '📏 距離条件を評価中',
      resolve_result:                  '🔍 座標を解決中',
      compute_bbox_from_points:        '📐 出口カバレッジを計算中',
      compute_area_from_landmark_bearing: '🧭 ランドマーク方位からエリアを計算中',
      log_flow_step: '📋 フローステップを記録中',
    },
    // Settings modal
    settings: {
      title:       '設定',
      langTitle:   '言語 / Language',
      langRow:     '表示言語',
      modelTitle:  'モデル',
      settingsBtn: '⚙️ 設定',
      l1confirm:   'L1-1（確認文の先出し）',
      l1:          'L1-2（クエリ解析）',
      l1_3:        'L1-3（広域の絞り込み・地名の解釈）',
      l2_1:        'L2-1（通常クエリの関連性・カテゴリ）',
      l2_2:        'L2-2（Targetの関連性）',
      l3:          'L3（絞り込みの目印提案）',
      l1cWhy:      'ユーザーの依頼を一文で復唱して確認するだけの軽量処理。解析(L1-2)と並行して真っ先に出すので、速さ優先で Haiku 推奨。',
      l1Why:       '自然文→構造化スキーマの最重要工程。目印(proximity)と対象(target)の切り分け、「AとBの間」等の解釈に推論力が要る → Sonnet推奨。',
      l1_3Why:     'proximityが広すぎる時（「鎌倉市」→駅/エリア列挙）や、口語的な地名の解釈（「青山」→南青山/北青山の「もしかして」）を世界知識で担う。実在検証はJSが行うので実在地名を精度良く挙げる力が要る → Sonnet推奨。',
      l2_1Why:     'カテゴリの分野判断（ラーメン屋＝「レストラン>和食」を残す等）にニュアンスが要る → Sonnet推奨。',
      l2_2Why:     '店名の機微から意図一致を4段階判定（definitely/probably/…） → Sonnet推奨。',
      l3Why:       '近傍の目印から区別しやすいものを選ぶ軽量・定型タスク → Haikuで十分・高速。',
      l2nullTitle: 'L2-1：カテゴリ未設定の扱い',
      l2nullHint:  '（カテゴリ情報が無い候補）',
      l2nullRow:   'カテゴリ=null の候補',
      l2nullInclude: '候補に含める',
      l2nullExclude: '候補に含めない',
      maxcondTitle: '条件の上限',
      maxcondHint:  '（近くにあるものの数・0〜5）',
      maxcondRow:   'conditionの最大数',
      weightTitle: 'スコアの重みづけ',
      weightHint:  '（何を重視するか・合計100%）',
      wRel:        '関連性（意図の一致）',
      wCond:       '条件からの距離（ローソン・バス停等）',
      wAnchor:     'Proximityからの距離（西大島等）',
      conclTitle:  '結論の出し方',
      conclHint:   '（言い切り ⇔ 慎重）',
      decCautious: '慎重（同程度多め）',
      decDecisive: '言い切り（gold積極）',
      decLabel:    '言い切り度',
      scoreNote:   '※ スコアの変更は次の検索から反映されます',
      tabBasic:    '基本',
      tabScore:    'スコア',
      tabJudge:    '判定方式',
      judgeTitle:  '判定方式',
      judgeHint:   '（ハード=候補から除外 / ソフト=スコア加点）',
      sameBuildingRow: '同じビル（same_building）',
      floorsRow:   '階数（floors）',
      hardOpt:     'ハード（除外）',
      softOpt:     'ソフト（加点）',
      judgeNote:   '※ ハードは条件を満たさない候補を除外、ソフトは満たすほど加点します。判定不能（建物データ無し等）の候補は除外しません。変更は次の検索から反映されます。',
      resetBtn:    '↺ すべてデフォルトに戻す',
      closeBtn:    '閉じる',
    },
  },
  en: {
    appTitle:      'Geonator',
    langBtn:       '🌐 日本語に変更',
    placeholder:   'Describe location… (press Enter twice to send)',
    searchboxPlaceholder: 'Search a place directly… (press Enter twice to send)',
    searchBtn:     'Search',
    clearChat:     'Clear Chat',
    debugOff:      '🔍 Debug OFF',
    debugOn:       '🔍 Debug ON',
    mapHide:       '🗺 Map OFF',
    mapShow:       '🗺 Map ON',
    procViewOn:    '🔧 Processing View ON',
    procViewOff:   '🔧 Processing View OFF',
    voiceOn:       '🔊 Voice ON',
    voiceOff:      '🔊 Voice OFF',
    staticMapCap:  'Showing up to top 5',
    staticMapAlt:  'Result map (top 5)',
    staticMapLoading: 'Loading map…',
    staticMapError:   'Could not load the map',
    thinking:      'Thinking',
    examplesLabel: 'Examples',
    mapReady:      'Map ready',
    mapLoading:    'Loading map…',
    welcome: 'Hi, I\'m Geonator! Where would you like to search?',
    roleUser:      'Caller',
    roleAssistant: 'AI Agent',
    roleL0:        'Conversation Agent',
    roleProcessing:'Processing Agent',
    roleThinking:  'AI Thinking',
    roleError:     'Error',
    roleDebug:     'Debug Pause',
    roleHint:      '💭 More info needed',
    priorityLabels:   ['Top Candidate', '2nd Candidate', '3rd Option', '4th Option', '5th Option'],
    priorityBadges:   ['⭐ Top Candidate', '🔵 2nd Candidate', '⚪'],
    probableArea:     'Likely in this area',
    hintTitle:        (n) => `💭 Need more info (${n} more searches)`,
    hintPlaceholder:  'Type what you know…',
    hintSubmit:       '▶ Continue with this info',
    hintSkip:         'Skip',
    hintDone:         '✓ Continuing',
    pickNumberHint:   'Please reply with a number (e.g. 1) or a word like "first"/"middle"/"last" — or just click a button.',
    feedbackPrompt:   'What would you like to do next? Reply with a number or a word.',
    connecting:       'Connecting to Claude…',
    pausedHint:       '⏸ Waiting for your input…',
    retryBtn:         '🔄 Retry',
    cancelBtn:        'Cancel',
    cancelled:        'Cancelled.',
    errGeneric:       'Something went wrong. Please try again.',
    errNetwork:       'Network error. Check your connection and try again.',
    errTimeout:       'The request timed out. Please try again.',
    errRateLimit:     'Too many requests (rate limit). Please wait a moment and retry.',
    errCancelled:     'Cancelled.',
    capWarnHead:      '⚠ Some data hit its per-query limit; a few candidates may be missing:',
    capTQ:            n => `・Tilequery hit its limit (${n}); raise it in settings`,
    capSB:            n => `・Search Box hit its limit (${n}); raise it in settings`,
    capISO:           n => `・Isochrone hit its limit (${n}); raise it in settings`,
    debugPaused:      (s) => `⏸ Debug paused — check the ${s} then click "Next Step"`,
    debugNext:        '▶ Next Step',
    debugDone:        '✓ Done',
    confirmed:        'Confirmed',
    tools: {
      get_midpoint_area:               '🗺  Computing midpoint',
      search_nearby_poi:               '🔍 Searching POIs',
      scan_street_features:            '📡 Scanning street features',
      draw_search_boundary:            '📐 Drawing search area',
      add_candidate_markers:           '📌 Adding candidate pins',
      clear_map_elements:              '🧹 Clearing map',
      finalize_location_marker:        '✅ Marking confirmed location',
      get_facing_road:                 '🛣  Checking road type',
      get_route_pois:                  '🗺  Checking route POIs',
      scan_natural_features:           '🌿 Scanning natural features',
      show_probable_area:              '🔴 Showing probable area',

      evaluate_distance:               '📏 Evaluating distance',
      resolve_result:                  '🔍 Resolving coordinates',
      compute_bbox_from_points:        '📐 Computing exit coverage bbox',
      compute_area_from_landmark_bearing: '🧭 Computing bearing area',
      log_flow_step: '📋 Logging flow step',
    },
    // Settings modal
    settings: {
      title:       'Settings',
      langTitle:   'Language / 言語',
      langRow:     'Display language',
      modelTitle:  'Models',
      settingsBtn: '⚙️ Settings',
      l1confirm:   'L1-1 (early confirmation)',
      l1:          'L1-2 (query parsing)',
      l1_3:        'L1-3 (broad-area narrowing · place interpretation)',
      l2_1:        'L2-1 (general-query relevance · category)',
      l2_2:        'L2-2 (target relevance)',
      l3:          'L3 (refinement landmark suggestions)',
      l1cWhy:      'Just restates the user request in one line, in parallel with parsing (L1-2), shown first — so speed matters. Haiku recommended.',
      l1Why:       'The heaviest reasoning step: free text → structured schema (proximity vs target, "between A and B", etc.). Sonnet recommended.',
      l1_3Why:     'Handles broad proximities (e.g. "Kamakura City" → list stations/areas) and colloquial place interpretation (e.g. "Aoyama" → "did you mean Minami-Aoyama/Kita-Aoyama") from world knowledge. JS grounds them via Search Box, so accurate real place names matter. Sonnet recommended.',
      l2_1Why:     'Judging category domains needs nuance (keep "restaurant>Japanese" for a ramen shop). Sonnet recommended.',
      l2_2Why:     'Rates intent match from subtle name cues (4 levels: definitely/probably/…). Sonnet recommended.',
      l3Why:       'Lightweight, templated: pick distinguishing nearby landmarks. Haiku is enough and fast.',
      l2nullTitle: 'L2-1: category=null handling',
      l2nullHint:  '(candidates with no category info)',
      l2nullRow:   'Candidates with category=null',
      l2nullInclude: 'Include as candidates',
      l2nullExclude: 'Exclude from candidates',
      maxcondTitle: 'Condition limit',
      maxcondHint:  '(number of nearby features · 0–5)',
      maxcondRow:   'Max conditions',
      weightTitle: 'Score weighting',
      weightHint:  '(what to prioritize · sums to 100%)',
      wRel:        'Relevance (intent match)',
      wCond:       'Distance from conditions (Lawson, bus stop, etc.)',
      wAnchor:     'Distance from proximity (e.g. Nishi-ojima)',
      conclTitle:  'How to conclude',
      conclHint:   '(decisive ⇔ cautious)',
      decCautious: 'Cautious (more ties)',
      decDecisive: 'Decisive (favor gold)',
      decLabel:    'Decisiveness',
      scoreNote:   '※ Scoring changes apply from the next search',
      tabBasic:    'Basic',
      tabScore:    'Score',
      tabJudge:    'Match mode',
      judgeTitle:  'Match mode',
      judgeHint:   '(hard = exclude candidates / soft = score bonus)',
      sameBuildingRow: 'Same building (same_building)',
      floorsRow:   'Floor count (floors)',
      hardOpt:     'Hard (exclude)',
      softOpt:     'Soft (bonus)',
      judgeNote:   '※ Hard excludes candidates that fail the criterion; soft adds a score bonus the closer they match. Candidates that can\'t be judged (no building data, etc.) are not excluded. Applies from the next search.',
      resetBtn:    '↺ Reset all to defaults',
      closeBtn:    'Close',
    },
  },
};

/** Mirror of MapboxMCPClient._capBBox — cap bbox to ±500m each side. */
function _capBBoxFE(bbox, maxHalfM = 500) {
  const [minX, minY, maxX, maxY] = bbox;
  const cx   = (minX + maxX) / 2;
  const cy   = (minY + maxY) / 2;
  const dLng = maxHalfM / (111320 * Math.cos(cy * Math.PI / 180));
  const dLat = maxHalfM / 110540;
  const hw   = Math.min((maxX - minX) / 2, dLng);
  const hh   = Math.min((maxY - minY) / 2, dLat);
  return [cx - hw, cy - hh, cx + hw, cy + hh];
}

function _esc(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function _formatMsg(text) {
  return _esc(text)
    .replace(/\n/g, '<br>')
    .replace(/\*\*(.*?)\*\*/g, '<strong>$1</strong>')
    .replace(/`(.*?)`/g,
      '<code style="background:rgba(255,255,255,.08);padding:1px 5px;border-radius:4px;font-size:.9em">$1</code>'
    );
}

// ═══════════════════════════════════════════════════════════════
// Boot
// ═══════════════════════════════════════════════════════════════

window.addEventListener('DOMContentLoaded', async () => {
  const app = new LocationFinderApp();
  await app.initialize();
});
