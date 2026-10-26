// ============================================================
// MATCHING (name・住所・座標の一致判定ロジック)
// ============================================================
// apj_tpm_demo/search_ai_compare/lib/matching.js (2026-09-06時点) からそのまま移植。
// あちらでGoogle/Mapbox結果の名寄せ用に検証済みのnamesMatch/normalizeNameForMatch等を、
// geonator_gpt_liveのdirect-geocode短絡判定（query-engine.js _tryDirectGeocode）で
// そのまま流用する（正規化・完全一致判定のロジックを二重に作らないため、2026-10-19）。
// 2プロジェクト間でビルド/モジュール共有の仕組みが無いため、このファイルはgeonator_gpt_live側で
// 独立管理する（search_ai_compare側の更新は自動反映されない）。
// <script>タグでquery-engine.jsより前に読み込み、グローバル関数として提供する。

// 2点間の距離をhaversine公式で概算(km)。proximity/locationからの近さの目安表示にのみ使うので厳密な測地線計算はしない。
const EARTH_RADIUS_KM = 6371;
function haversineDistanceKm(lat1, lng1, lat2, lng2) {
  const toRad = d => d * Math.PI / 180;
  const dLat = toRad(lat2 - lat1), dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat/2)**2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng/2)**2;
  return EARTH_RADIUS_KM * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));
}

// 全角/半角・カタカナ半角などをNFKCで統一し、異体字(髙→高等)・「ヶ/ケ/ガ/が」表記ゆれ・法人格を除去し、
// 記号(ハイフン・&・中黒・括弧等)と空白を除去して比較用の文字列を作る。
// 記号は個別に列挙せず、Unicode区分(\p{P}=punctuation, \p{S}=symbol)単位でまとめて除去する
// (「セブン-イレブン」⇔「セブンイレブン」、「スターバックス・コーヒー」⇔「スターバックスコーヒー」、
//  「稲村が崎」⇔「稲村ガ崎」、「株式会社セブン-イレブン・ジャパン」⇔「セブン-イレブン・ジャパン」等の表記ゆれを吸収)。
// 括弧は記号(かっこ自体)だけ除去し中身の文字列は残す(例:「(渋谷店)」→「渋谷店」)。
// 注意: 「ー」(カタカナ長音符, U+30FC)はUnicode上Letter区分でありP/Sに含まれないため、
// 「スーパー」のような長音を含む語がこの除去で壊れることはない
function normalizeNameForMatch(s) {
  if (!s) return '';
  let t = canonicalizeVariantKanji(s.normalize('NFKC'));
  t = unifyKaNotation(t);
  t = stripCorporateEntity(t);
  return t.replace(/[\p{P}\p{S}]/gu, '').replace(/\s+/g, '').toLowerCase();
}

// POI名でGoogle/Mapbox間の法人格の有無・表記が非対称になりやすいため除去する(例:
// 「株式会社セブン-イレブン・ジャパン」⇔「セブン-イレブン・ジャパン」、「(株)ローソン」⇔「ローソン」)。
// 前株(先頭)/後株(末尾)どちらの位置にも出現するためアンカーせずグローバル置換する。
// 「医療法人社団」等、より長く具体的な表記を先に列挙し、その部分文字列(医療法人)だけが先に食われて
// 「社団」が消え残ることのないようにする(配列の並び順が重要)。
const CORPORATE_ENTITY_RE = new RegExp([
  '地方独立行政法人', '独立行政法人',
  '医療法人社団', '医療法人',
  '社会福祉法人', '学校法人', '宗教法人',
  '特定非営利活動法人', '一般社団法人', '一般財団法人', '公益社団法人', '公益財団法人',
  '株式会社', '有限会社', '合同会社', '合資会社', '合名会社',
  '\\(株\\)', '（株）', '\\(有\\)', '（有）',
].join('|'), 'g');
function stripCorporateEntity(s) {
  return s.replace(CORPORATE_ENTITY_RE, '');
}

// Google/Mapbox間で表記が割れやすい旧字体/異体字を新字体へ統一する(NFKCは字体の違いまでは統一しない)。
// 安全性の高い頻出ペアのみを辞書化。将来ペアを追加しやすいようプレーンオブジェクトのままにしておく。
// POI名・住所どちらの正規化からも呼ぶ(建物名・地名・店舗名のどれにも出現し得るため)。
const VARIANT_KANJI_MAP = {
  '髙': '高', '﨑': '崎', '邊': '辺', '邉': '辺',
  '齋': '斎', '齊': '斉', '澤': '沢', '龍': '竜',
  '國': '国', '學': '学',
};
const VARIANT_KANJI_RE = new RegExp(Object.keys(VARIANT_KANJI_MAP).join('|'), 'g');
function canonicalizeVariantKanji(s) {
  return s.replace(VARIANT_KANJI_RE, ch => VARIANT_KANJI_MAP[ch]);
}

// 都道府県名の先頭位置を探し、それより前(国名「日本」や郵便番号など)を丸ごと切り捨てる
// (「日本、〒106-0032 東京都港区...」→「東京都港区...」。都道府県名を含めた形で残す)
const PREFECTURE_RE = /(北海道|東京都|京都府|大阪府|[一-鿿々]{2,3}県)/;
function stripBeforePrefecture(s) {
  const m = s.match(PREFECTURE_RE);
  return m ? s.slice(m.index) : s;
}

// 「ヶ/ケ/ガ/が」は同じ地名でも表記が割れやすいため(千駄ヶ谷/千駄ケ谷/千駄が谷、稲村ヶ崎/稲村ガ崎/稲村が崎 等)、
// 比較用に「が」へ統一する(ガは片仮名の濁点付き「ケ」+濁点、がは平仮名。同じ音でも表記元が異なるだけで別文字なので
// NFKCでは変換されない。地名・店舗名どちらにも出現するため、name用/address用の正規化どちらからも呼ぶ)。
// 漢字に挟まれた場合だけを対象にする(前後を要求): 「ガスト」「ケンタッキー」「メガネスーパー」のような
// 通常のカタカナ語(前後がカタカナ)まで誤って書き換えてしまう事故を防ぐため。地名の「ヶ/ケ/ガ」は
// 稲村ヶ崎・霞ヶ関・千駄ヶ谷のように必ず漢字+ヶ/ケ/ガ+漢字の形になるため、この限定で実害なく両立できる。
function unifyKaNotation(s) {
  return s.replace(/(?<=\p{Script=Han})[ヶケガ](?=\p{Script=Han})/gu, 'が');
}

// 都道府県の直後に続く「郡」区分は省略されることがある(例:「青森県上北郡六戸町」⇔「青森県六戸町」)ため、
// 郡名(番地の数字やハイフンを含まない1〜6文字)+「郡」をまとめて除去する。
// ただし「郡」の直後から町/村に達するまでの間に「市」を挟む場合は除去しない(例:「奈良県大和郡山市」の
// 「郡」は郡区分ではなく市名の一部。日本の行政区画上、郡の構成要素は町・村のみで市を含み得ないため、
// 間に市があるという事実だけで「これは郡ではない」と機械的に判定できる)。
const COUNTY_RE = /^(北海道|東京都|京都府|大阪府|[一-鿿々]{2,3}県)[^\d\s,、\-]{1,6}郡(?=[^\d\s,、\-市]{1,6}[町村])/;
function stripCountySegment(s) {
  return s.replace(COUNTY_RE, '$1');
}

// 漢数字(〇/一〜九/十)の連続を算用数字に変換する(0〜99程度の丁目・番地・号を想定)
// 例: "三"→"3"、"十一"→"11"、"二十三"→"23"。変換対象外の文字が混じる場合はそのまま返す。
const KANJI_DIGIT_MAP = { '〇': 0, '○': 0, '零': 0, '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9 };
function kanjiNumeralToArabic(str) {
  if (str.indexOf('十') === -1) {
    let out = '';
    for (const ch of str) out += (KANJI_DIGIT_MAP[ch] !== undefined ? KANJI_DIGIT_MAP[ch] : ch);
    return out;
  }
  const parts = str.split('十');
  if (parts.length !== 2) return str; // "十"が複数回登場するなど想定外のパターンはそのまま
  const [before, after] = parts;
  const tens = before === '' ? 1 : KANJI_DIGIT_MAP[before];
  const ones = after === '' ? 0 : KANJI_DIGIT_MAP[after];
  if (tens === undefined || ones === undefined) return str;
  return String(tens * 10 + ones);
}
// 「丁目/番地/番/号」の直前にある漢数字だけを変換対象にする(地名自体に含まれる漢数字は変換しない)。
// 例: 「六本木」「三田」「二子玉川」等は数字ではなく地名の一部なので素通りさせる。
function kanjiNumeralsToArabic(s) {
  return s.replace(/[〇○零一二三四五六七八九十]+(?=丁目|番地|番|号)/g, kanjiNumeralToArabic);
}

// 住所でよく省略される地名区分の接頭辞(大字・小字・字)は、片方にだけ付いていると不一致の原因になるため無視する。
// 「大字」「小字」を先に除去してから残った単独の「字」を除去する(「小字」の「字」を二重に消さないための順序)。
function stripAddressDivisionPrefixes(s) {
  return s.replace(/大字|小字/g, '').replace(/字/g, '');
}

// 号までの番地の数字列より後ろに残るテキスト(建物名)は、フロア表記(●階/●F/B●/地下●階)を含まない場合に限り無視する。
// フロア表記が含まれる場合は何もしない(同一建物内の別テナント、例:異なる階の同名店舗を誤って同一視しないため)。
const FLOOR_RE = /(\d+\s*(階|f)|b\d+|地下\d*階?)/i;
function stripBuildingNameIfNoFloor(s) {
  // 住所内で最初に現れる数字(丁目・番地・号)のチェーンまでを住所本体、それ以降を建物名候補とする。
  // (末尾の数字を基準にすると「サンシャインビル3F」のようにフロア表記自体に数字がある場合を取り違えるため)
  const m = s.match(/^(.*?\d[\d-]*)(.{1,50})?$/);
  if (!m) return s;
  const [, base, suffix] = m;
  if (!suffix) return s; // 番地チェーンの後に何も残らない場合は何もしない
  if (FLOOR_RE.test(suffix)) return s;
  return base;
}

// 住所比較用: 都道府県より前(国名/郵便番号)を除去し、丁目・番地・番・号や各種ハイフン類(全角/半角/長音)を単一の"-"に統一する
// (Googleは郵便番号が入っていないケースがあるため、郵便番号自体は「あれば無視する」形にする)
function normalizeAddressForMatch(s) {
  if (!s) return '';
  let t = canonicalizeVariantKanji(s.normalize('NFKC')); // 髙→高 等の異体字ゆれを吸収
  t = unifyKaNotation(t); // 「ヶ/ケ/が」の表記ゆれを吸収
  t = stripBeforePrefecture(t);
  t = stripCountySegment(t); // 「郡」区分の省略ゆれを吸収
  t = kanjiNumeralsToArabic(t); // 「三丁目」= 「3丁目」のように漢数字表記ゆれを吸収
  t = stripAddressDivisionPrefixes(t); // 「大字」「小字」「字」の有無による表記ゆれを吸収
  t = t.replace(/〒?\d{3}-?\d{4}/g, '');           // 郵便番号(先頭で拾いきれなかった場合の保険)
  t = t.replace(/日本[、,]?/g, '').replace(/,?\s*Japan/gi, '');
  t = t.replace(/[‐‑‒–—―−ー\-]/g, '-'); // 各種ハイフン/長音記号→"-"
  t = t.replace(/(\d)の(?=\d)/g, '$1-'); // 「2の3」のような「の」区切りを"-"に統一
  t = t.replace(/丁目/g, '-').replace(/番地/g, '-').replace(/番/g, '-').replace(/号/g, '');
  t = stripBuildingNameIfNoFloor(t); // フロア表記がなければ末尾の建物名を無視
  t = t.replace(/[\s,、]+/g, '');
  t = t.replace(/-+/g, '-');
  return t.toLowerCase();
}

// ノイズ(全角半角/空白/記号/丁目番地のハイフン表記ゆれ等)は正規化で吸収した上で、完全一致のみを一致とみなす
// (containment不可: 例「入谷駅」に対して「セブンイレブン入谷駅前店」はマッチさせない)
// treatAsAddressの値に関わらず、まず記号ゆれに強いname用の厳密一致(normalizeNameForMatch)を必ず試す
// (例:「セブン-イレブン」⇔「セブンイレブン」はどちらの型でも一致してほしいため)。
// それでも一致しない場合に限り、address型クエリでは住所の断片(Googleは短く/市区町村名すら省略、
// Mapboxはより完全)として返ってくることがあるため、住所用の正規化+後方一致(短い方が長い方の末尾と一致)を許容する。
// (番地の数字列だけを見るフォールバックは廃止: 町名が違っても番地番号が偶然一致すると誤マッチするため)
function namesMatch(a, b, treatAsAddress) {
  const na = normalizeNameForMatch(a), nb = normalizeNameForMatch(b);
  if (na && nb && na === nb) return true;
  if (!treatAsAddress) return false;
  const aa = normalizeAddressForMatch(a), ab = normalizeAddressForMatch(b);
  if (!aa || !ab) return false;
  return aa === ab || aa.endsWith(ab) || ab.endsWith(aa);
}

// 2点間の実距離(haversine)がCOORD_MATCH_THRESHOLD_KM以内かどうかで「同じ場所」を判定する。
// (住所文字列は「号」の有無などプロバイダ間のデータ詳細度の差で不一致になりやすいため、
// address欄の一致判定は文字列比較ではなく座標ベースにしている。
// 以前は小数点3桁=約100m格子への丸め一致だったが、格子境界をまたぐと近接点でも不一致になる問題があったため、
// 実距離ベース(50m以内)に変更)
const COORD_MATCH_THRESHOLD_KM = 0.05;
function coordinatesMatch(a, b) {
  if (!a || !b) return false;
  const { lat: latA, lng: lngA } = a;
  const { lat: latB, lng: lngB } = b;
  if (latA == null || lngA == null || latB == null || lngB == null) return false;
  if (!Number.isFinite(latA) || !Number.isFinite(lngA) || !Number.isFinite(latB) || !Number.isFinite(lngB)) return false;
  return haversineDistanceKm(latA, lngA, latB, lngB) <= COORD_MATCH_THRESHOLD_KM;
}

// 住所データ自体が誤っている稀なケース(例:別自治体の住所が誤登録され、正規化後の文字列が
// たまたま一致する)を弾くための足切り。COORD_MATCH_THRESHOLD_KM(50m、入口とロビーのピンずれ等の
// 正常な誤差)より緩い150mを超えて離れている場合は、住所文字列が一致していても異常とみなし不一致にする
const ADDRESS_MATCH_ANOMALY_THRESHOLD_KM = 0.15;
function isAnomalousDistance(coordA, coordB) {
  if (!coordA || !coordB) return false; // 座標が無ければ足切りできない(住所文字列一致をそのまま信頼する)
  const { lat: latA, lng: lngA } = coordA;
  const { lat: latB, lng: lngB } = coordB;
  if (latA == null || lngA == null || latB == null || lngB == null) return false;
  if (!Number.isFinite(latA) || !Number.isFinite(lngA) || !Number.isFinite(latB) || !Number.isFinite(lngB)) return false;
  return haversineDistanceKm(latA, lngA, latB, lngB) > ADDRESS_MATCH_ANOMALY_THRESHOLD_KM;
}

// 住所文字列同士を正規化(normalizeAddressForMatch)して比較し、それで一致しなければ
// 緯度経度(haversine距離、COORD_MATCH_THRESHOLD_KM以内)にフォールバックする。プロバイダ間で住所の詳細度が
// 違う(号の有無等)ケースは正規化で吸収し、それでも吸収できない表記差は座標側で救済する二段構え
function addressOrCoordMatch(addressA, coordA, addressB, coordB) {
  if (namesMatch(addressA, addressB, true)) {
    return !isAnomalousDistance(coordA, coordB); // 住所文字列は一致しても実際の距離が異常なら誤登録とみなす
  }
  return coordinatesMatch(coordA, coordB); // ダメなら座標の近似一致にフォールバック
}

// listA の各要素について、listB内のどれかとname/位置が一致するかを判定し 'none'|'name'|'address'|'both' を返す
// 'both'は同一候補がname・位置両方を満たした時だけ成立させる(別々の候補がそれぞれ片方だけ満たした場合を
// 合成して完全一致扱いにすると、無関係な候補同士の組み合わせで誤って「完全一致」になってしまうため)。
function computeMatchCategories(listA, getNameA, getCoordA, getAddressA, listB, getNameB, getCoordB, getAddressB, treatNameAsAddress) {
  return listA.map(item => {
    const nameA = getNameA(item), coordA = getCoordA(item), addressA = getAddressA(item);
    let nameHit = false, addrHit = false, bothHit = false;
    for (const other of listB) {
      if (other === item) continue; // 万一listAとlistBが同一参照を含んでいても自己参照させない
      const nHit = namesMatch(nameA, getNameB(other), treatNameAsAddress);
      const aHit = addressOrCoordMatch(addressA, coordA, getAddressB(other), getCoordB(other));
      if (nHit && aHit) { bothHit = true; break; } // 同一候補が両方満たした時点で確定
      if (nHit) nameHit = true;
      if (aHit) addrHit = true;
    }
    return bothHit ? 'both' : nameHit ? 'name' : addrHit ? 'address' : 'none';
  });
}

const MATCHING_EXPORTS = {
  haversineDistanceKm,
  normalizeNameForMatch,
  normalizeAddressForMatch,
  namesMatch,
  coordinatesMatch,
  addressOrCoordMatch,
  computeMatchCategories,
  COORD_MATCH_THRESHOLD_KM,
};

if (typeof module === 'object' && module.exports) {
  module.exports = MATCHING_EXPORTS;
} else {
  Object.assign(window, MATCHING_EXPORTS);
}
