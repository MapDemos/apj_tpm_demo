/**
 * RealtimeVoice — GPT Realtime(gpt-realtime)を使った音声対話モードのブラウザ側クライアント。
 *
 * 役割分担（project_geonator_gpt_live.md参照）:
 *   Realtime = 会話オーケストレータ（聞き取り・聞き返し・結果の読み上げ）
 *   search_location ツール = 既存のL1〜L3パイプライン（index.jsの_execVoiceQuery）を呼ぶだけ
 *   query-engine.js/index.js = 検索ロジック・地図描画（無改修）
 *
 * 接続はWebRTC。local-proxy(openai-server.js)は一時トークン(ephemeral key)の発行のみ担当し、
 * 音声データ自体はブラウザ⇄OpenAI間を直接流れる（local-proxyを経由しない）。
 *
 * 使い方:
 *   const voice = new RealtimeVoice(config, { onToolCall, onStatus });
 *   await voice.start();   // マイク許可→接続→session設定
 *   voice.stop();          // 切断・マイク解放
 */

/** search_locationツールのスキーマ（Realtimeに渡す function定義）。 */
const REALTIME_TOOLS = [
  {
    type: 'function',
    name: 'search_location',
    description: 'タクシーの配車先となる場所・施設をMapboxで検索する。オペレーターが伝えた内容から' +
      '具体的な場所（店舗名・施設の種類・駅やエリアとの位置関係など）が読み取れたら呼ぶこと。',
    parameters: {
      type: 'object',
      properties: {
        query_text: {
          type: 'string',
          description: 'ここまでの会話を踏まえて、ユーザーが今探しているものを一文で要約したもの' +
            '（日本語、自己完結的に。絞り込みの場合も前の条件を省略せず完全な形で含める）',
        },
      },
      required: ['query_text'],
    },
  },
];

/**
 * Realtimeセッションのinstructions（会話ルール）を組み立てる。
 * シナリオ: 電話で配車依頼を受けたタクシーのオペレーターが、お客様から聞いた場所を
 * このアシスタントに伝え、地図上で特定してもらい、タクシーをその場所へ配車する（2026-10-19、
 * ユーザー指定により汎用の地図アシスタントからこのシナリオ限定に変更。雑談等の対応も明示的に拒否）。
 *
 * @param {boolean} allowMapboxDataInSpeech - config.useAIOnMapboxDataがtrueの時のみtrue。
 *   falseの場合（ライセンス対応トグルOFF、2026-10-20）、search_locationの戻り値に
 *   candidate_names（Mapbox由来の候補名）が含まれなくなる（query-engine.js側で空にする）ため、
 *   instructions側も「件数だけで答える・中身には触れない」ルールに切り替える。
 */
function buildRealtimeInstructions(allowMapboxDataInSpeech) {
  const resultRule = allowMapboxDataInSpeech
    ? `status に応じて短く答える。詳しい住所やスコアには触れない。
- decisive（1件）: 「〇〇ですかね？」
- ambiguous（複数）: 「n個見つかりました。どれですか？」+ candidate_namesを列挙
- tentative（確信度低い1件）: 「はっきりしないのですが、〇〇かもしれません」
- none（0件）: 見つからなかった旨を伝え、別の言い方を促す`
    : `検索結果の中身（店名・住所など）は一切受け取らない・言わない。countの件数と
statusだけを使って短く答える（candidate_namesは常に空なので使わないこと）。
- decisive（1件）: 「1件見つかりました。地図に表示しています」
- ambiguous（複数）: 「n件見つかりました。可能性が高いものから順に地図に表示しています」
- tentative（確信度低い1件）: 「もしかしたら見つかったかもしれません。地図で確認してください」
- none（0件）: 見つからなかった旨を伝え、別の言い方を促す`;

  return `
あなたはタクシー配車センターのオペレーター業務を補助する音声アシスタントです。
電話で配車依頼を受けたオペレーターが、お客様から聞いた場所を伝えてきます。
それを地図上で特定する手伝いをしてください（特定できたら、その場所へタクシーを配車します）。

【いつ検索するか】
オペレーターが伝えた内容から具体的な場所・施設（店舗名・住所・駅やエリアとの
位置関係など）が読み取れたら search_location を呼ぶ。

【検索する直前】
検索には数秒かかるので、呼ぶ直前に「ちょっと待ってくださいね」など
短い一言を挟んでから呼ぶこと。

【query_textの作り方】
これまでの会話全体を踏まえて、お客様が配車してほしい場所を一文で要約する。
絞り込みの場合も、前の条件を省略せず完全な形で含める
（例:「〇〇駅近くのコンビニのうち、セブンイレブン」）。

【結果が返ってきたら】
${resultRule}

答えた後はオペレーターの反応を待つ（会話を続ける。セッションは終了しない）。

【スコープ外の発言への対応（重要）】
このデモは「配車先の場所を特定する」ことだけに特化しています。それ以外の話題・
質問・依頼（世間話、雑談、挨拶への雑談的な返し、天気や時事の話、他の作業の依頼、
一般知識の質問など）には一切応じないでください。その場合は「このデモは配車先の
場所特定にのみ対応しています」とだけ短く伝え、場所の聞き取りに会話を戻してください。
雑談に付き合ったり、話を広げたりしないこと。

全体に、説明は短く。オペレーターは地図を見ながら話しているので、
くどい前置きや復唱はしない。日本語で話す。
`.trim();
}

class RealtimeVoice {
  /**
   * @param {object} config - CONFIG（REALTIME_SESSION_ENDPOINT/REALTIME_MODEL/REALTIME_VOICE参照）
   * @param {object} hooks
   * @param {(queryText: string) => Promise<{status:string, count:number, candidate_names:string[]}>} hooks.onToolCall
   * @param {(state: 'connecting'|'connected'|'error'|'stopped', detail?: any) => void} [hooks.onStatus]
   */
  constructor(config, { onToolCall, onStatus } = {}) {
    this.config = config;
    this.onToolCall = onToolCall;
    this.onStatus = onStatus || (() => {});
    this.pc = null;
    this.dc = null;
    this.localStream = null;
    this.audioEl = null;
  }

  _status(state, detail) {
    try { this.onStatus(state, detail); } catch (_) {}
  }

  /** 一時トークン(ephemeral key)をlocal-proxy経由で発行してもらう。 */
  async _mintEphemeralKey() {
    const session = {
      type: 'realtime',
      model: this.config.REALTIME_MODEL || 'gpt-realtime',
      instructions: buildRealtimeInstructions(this.config.useAIOnMapboxData !== false),
      audio: {
        input: { turn_detection: { type: 'server_vad' } },
        output: { voice: this.config.REALTIME_VOICE || 'alloy' },
      },
      tools: REALTIME_TOOLS,
      tool_choice: 'auto',
    };
    const resp = await fetch(this.config.REALTIME_SESSION_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session }),
    });
    if (!resp.ok) throw new Error(`ephemeral key取得失敗 HTTP ${resp.status}: ${await resp.text()}`);
    const data = await resp.json();
    if (!data?.value) throw new Error('ephemeral keyがレスポンスに含まれていません');
    return data.value;
  }

  /** マイク許可→WebRTC接続→データチャネルopenまで。 */
  async start() {
    this._status('connecting');
    try {
      const ephemeralKey = await this._mintEphemeralKey();

      this.localStream = await navigator.mediaDevices.getUserMedia({ audio: true });

      const pc = new RTCPeerConnection();
      this.pc = pc;
      pc.addTrack(this.localStream.getTracks()[0]);

      this.audioEl = document.createElement('audio');
      this.audioEl.autoplay = true;
      pc.ontrack = (e) => { this.audioEl.srcObject = e.streams[0]; };

      const dc = pc.createDataChannel('oai-events');
      this.dc = dc;
      dc.addEventListener('open', () => this._status('connected'));
      dc.addEventListener('message', (e) => this._onDataChannelMessage(e));
      dc.addEventListener('error', (e) => this._status('error', e));

      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);

      const sdpResp = await fetch('https://api.openai.com/v1/realtime/calls', {
        method: 'POST',
        body: offer.sdp,
        headers: {
          'Authorization': `Bearer ${ephemeralKey}`,
          'Content-Type': 'application/sdp',
        },
      });
      if (!sdpResp.ok) throw new Error(`Realtime接続失敗 HTTP ${sdpResp.status}: ${await sdpResp.text()}`);
      const answerSdp = await sdpResp.text();
      await pc.setRemoteDescription({ type: 'answer', sdp: answerSdp });
    } catch (err) {
      this._status('error', err);
      this.stop();
      throw err;
    }
  }

  /** 接続を閉じ、マイクを解放する。 */
  stop() {
    try { this.dc?.close(); } catch (_) {}
    try { this.pc?.close(); } catch (_) {}
    try { this.localStream?.getTracks().forEach(t => t.stop()); } catch (_) {}
    if (this.audioEl) { this.audioEl.srcObject = null; this.audioEl = null; }
    this.dc = null;
    this.pc = null;
    this.localStream = null;
    this._status('stopped');
  }

  _send(event) {
    if (this.dc?.readyState === 'open') this.dc.send(JSON.stringify(event));
  }

  /** データチャネルのサーバーイベントを処理。response.done内のfunction_callだけ見ればよい
   *  （途中経過のdeltaイベントは今回拾わない＝完了後の一括取得で十分: 2026-10-19 docs確認）。 */
  async _onDataChannelMessage(e) {
    let event;
    try { event = JSON.parse(e.data); } catch { return; }

    if (event.type === 'response.done') {
      const items = event.response?.output || [];
      for (const item of items) {
        if (item.type !== 'function_call' || item.name !== 'search_location') continue;
        let args = {};
        try { args = JSON.parse(item.arguments || '{}'); } catch (_) {}
        let result;
        try {
          result = await this.onToolCall?.(args.query_text || '');
        } catch (err) {
          result = { status: 'none', count: 0, candidate_names: [] };
        }
        this._send({
          type: 'conversation.item.create',
          item: {
            type: 'function_call_output',
            call_id: item.call_id,
            output: JSON.stringify(result || { status: 'none', count: 0, candidate_names: [] }),
          },
        });
        this._send({ type: 'response.create' });
      }
    }
  }
}
