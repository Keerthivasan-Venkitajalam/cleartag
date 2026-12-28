import { describe, expect, it } from 'vitest';
import { allText, detectLanguage } from '../src/core/lang';

// Language detection is a pure, self-contained guess that feeds the suggested document language
// (WCAG 3.1.1). These tests lock in its precision contract: every script it claims to tell apart,
// the two disambiguations it makes, and above all that it stays quiet rather than label a document
// with a language it is not confident about.

const EN = 'The council voted on the final list of projects, and the city completed forty of them this year in the east side of town near the river bank.';
const AR = 'صوت المجلس البلدي على القائمة النهائية للمشاريع وأكملت المدينة أربعين منها هذا العام في الجانب الشرقي من المدينة بالقرب من النهر.';
const ZH = '市议会通过了最终的项目清单，今年城市完成了其中四十个，公园的支出也增加了很多，大家都很满意这个结果。';

describe('detectLanguage: scripts', () => {
  it('names a language outright from a non-Latin script', () => {
    expect(detectLanguage(ZH)).toBe('zh');
    expect(detectLanguage('시의회는 최종 프로젝트 목록을 승인했으며 올해 도시는 그중 마흔 개를 완료했고 공원 지출도 늘었습니다.')).toBe('ko');
    expect(detectLanguage(AR)).toBe('ar');
    expect(detectLanguage('מועצת העיר אישרה את הרשימה הסופית של הפרויקטים והעיר השלימה ארבעים מהם השנה בצד המזרחי של העיר ליד הנהר הגדול.')).toBe('he');
    expect(
      detectLanguage('Το δημοτικό συμβούλιο ενέκρινε τον τελικό κατάλογο των έργων και η πόλη ολοκλήρωσε σαράντα από αυτά φέτος στο ανατολικό τμήμα.'),
    ).toBe('el');
    expect(detectLanguage('สภาเมืองได้อนุมัติรายชื่อโครงการสุดท้ายและเมืองได้ดำเนินการเสร็จสิ้นสี่สิบโครงการในปีนี้ทางด้านตะวันออกของเมือง')).toBe('th');
    expect(detectLanguage('नगर परिषद ने परियोजनाओं की अंतिम सूची को मंजूरी दी और शहर ने इस साल उनमें से चालीस को पूरा किया।')).toBe('hi');
  });

  it('separates Chinese from Japanese by the presence of kana', () => {
    // Mostly kanji with only a little kana is still Japanese, not Chinese.
    expect(detectLanguage('市議会承認最終事業一覧今年完了四十件東部地区実施公園支出増加大。のです。')).toBe('ja');
    // The same Han characters with no kana at all read as Chinese.
    expect(detectLanguage(ZH)).toBe('zh');
  });

  it('separates Ukrainian from Russian by its own letters', () => {
    expect(detectLanguage('Городской совет утвердил окончательный список проектов, и город завершил сорок из них в этом году у реки.')).toBe('ru');
    expect(detectLanguage('Міська рада затвердила остаточний список проектів, і місто завершило сорок з них цього року біля річки.')).toBe('uk');
  });
});

describe('detectLanguage: main language of a mixed-script document', () => {
  // A non-Latin script decides only when it is at least as common as the Latin-script text, so a
  // mostly-Latin document with a non-Latin minority keeps its real main language.
  it('does not let a non-Latin minority override a Latin-script majority', () => {
    expect(detectLanguage(`${EN} ${AR.slice(0, Math.floor(AR.length * 0.66))}`)).toBe('en');
    expect(detectLanguage(`${EN} ${EN} ${ZH}${ZH}`)).toBe('en');
  });

  it('still names the script when the document is mostly non-Latin', () => {
    // Arabic prose with a few Latin brand names is Arabic, not undefined.
    expect(detectLanguage(`${AR} Microsoft Google Apple`)).toBe('ar');
  });

  // These say more in fewer characters: the Latin letters outnumber them, and still the text is theirs.
  it('keeps Japanese, Chinese and Korean manuals full of product names in their own language', () => {
    expect(
      detectLanguage(
        'このガイドでは Google Chrome と Microsoft Edge に ClearTag をインストールする方法を説明します。まず Chrome Web Store を開き、検索欄に ClearTag と入力してください。次に Add to Chrome を選びます。PDF ファイルを開くと Checks タブに結果が表示されます。',
      ),
    ).toBe('ja');
    // Kana and kanji count together: neither alone is a quarter of this one.
    expect(
      detectLanguage(
        '本研究では Transformer と Convolutional Neural Network を用いた画像認識の性能を比較した。ImageNet と CIFAR における実験の結果、Vision Transformer の精度が最も高かった。実装には PyTorch と TensorFlow を使用した。',
      ),
    ).toBe('ja');
    expect(
      detectLanguage(
        '本指南介绍如何在 Google Chrome 和 Microsoft Edge 中安装 ClearTag。请先打开 Chrome Web Store，搜索 ClearTag，然后点击 Add to Chrome 按钮。打开 PDF 文件后，可以在 Checks 页面查看结果。',
      ),
    ).toBe('zh');
    expect(
      detectLanguage(
        '이 안내서는 Google Chrome 과 Microsoft Edge 에 ClearTag 를 설치하는 방법을 설명합니다. 먼저 Chrome Web Store 를 열고 ClearTag 를 검색한 다음 Add to Chrome 을 누르세요. PDF 파일을 열면 Checks 탭에 결과가 표시됩니다.',
      ),
    ).toBe('ko');
  });
});

describe('detectLanguage: staying quiet when unsure', () => {
  it('returns nothing for a language it has no word list for, rather than guessing a near neighbour', () => {
    expect(
      detectLanguage('El consell va aprovar la llista final dels projectes i la ciutat en va completar quaranta aquest any a la banda est.'),
    ).toBeUndefined(); // Catalan
    expect(detectLanguage('A városi tanács jóváhagyta a projektek végleges listáját, és a város idén negyvenet fejezett be közülük keleten.')).toBeUndefined(); // Hungarian
    expect(detectLanguage('Senatus populusque Romanus leges tulit et urbs quadraginta opera hoc anno perfecit in parte orientali urbis.')).toBeUndefined(); // Latin
  });

  it('returns nothing when two languages are too close to call', () => {
    expect(detectLanguage('The council voted. El ayuntamiento aprobó la lista de proyectos de la ciudad este año.')).toBeUndefined();
  });

  it('returns nothing when there is too little text', () => {
    expect(detectLanguage('')).toBeUndefined();
    expect(detectLanguage('short text here')).toBeUndefined();
    expect(detectLanguage('1234567890 42 1000 2026 3.14 99')).toBeUndefined();
  });
});

describe('allText', () => {
  it('returns an empty string for a missing or empty index', () => {
    expect(allText(undefined)).toBe('');
    expect(allText({ pages: [] })).toBe('');
  });

  it('joins the runs of a page with spaces', () => {
    expect(allText({ pages: [{ runs: [{ str: 'Hello' }, { str: 'world' }] }] })).toBe('Hello world ');
  });

  it('stops reading once it has enough text, without starting another page', () => {
    const index = { pages: [{ runs: [{ str: 'x'.repeat(70_000) }] }, { runs: [{ str: 'SECOND' }] }] };
    expect(allText(index)).not.toContain('SECOND');
  });
});
