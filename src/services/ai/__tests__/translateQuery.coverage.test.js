import { translateToEnglish } from '../translateQuery';

// Typical things people type to find photos, written for this test (not from user data).
// [query, English sent to CLIP]. Queries about names or places have no photo vocabulary: the
// offline translator hands them back as typed, and OCR / place-name / date matching on the
// original words still applies.
const TRANSLATED = [
  ['猫', 'cat'], ['小狗', 'dog'], ['宝宝', 'baby'], ['日落', 'sunset'], ['日出', 'sunrise'],
  ['雪山', 'snow mountain'], ['海边', 'beach'], ['沙滩', 'beach'], ['森林', 'forest'],
  ['花', 'flower'], ['樱花', 'cherry blossom'], ['夜景', 'night view'], ['美食', 'food'],
  ['火锅', 'hot pot'], ['蛋糕', 'cake'], ['咖啡', 'coffee'], ['汽车', 'car'], ['自行车', 'bicycle'],
  ['飞机', 'airplane'], ['火车', 'train'], ['桥', 'bridge'], ['长城', 'great wall'],
  ['截图', 'screenshot'], ['收据', 'receipt'], ['海报', 'poster'], ['家人', 'family'],
  ['合影', 'group photo'], ['自拍', 'selfie'], ['婚礼', 'wedding'], ['毕业照', 'graduation'],
  ['烟花', 'fireworks'], ['圣诞树', 'christmas'], ['山上的日落', 'mountain sunset'],
  ['海边的小狗', 'beach dog'], ['公园里的花', 'park flower'], ['雨天的街道', 'rain street'],
  ['红色的汽车', 'red car'], ['白色的猫', 'white cat'], ['湖边的树', 'lake tree'],
  ['雪地里的孩子', 'snow baby'], ['夜晚的桥', 'night bridge'], ['朋友的生日蛋糕', 'friends birthday cake'],
  ['我的宠物', 'pet'], ['去海边玩的照片', 'beach'], ['蓝天白云', 'sky cloud'],
  ['小朋友在沙滩上玩', 'baby beach'], ['火车站', 'train station'], ['机场', 'airport'],
  ['爬山', 'hiking'], ['游泳', 'swimming'], ['滑雪', 'skiing'], ['露营', 'camping'],
  ['海灘', 'beach'], ['風景', 'scenery'], ['貓咪', 'cat'], ['夕陽', 'sunset'],
  ['dog 狗狗', 'dog'], ['cat 在海边', 'cat beach'],
];
const AS_TYPED = ['张伟', '三亚', '上海', '小明的毕业典礼致辞', '王小明', '李老师'];

describe('offline Chinese photo search vocabulary', () => {
  test.each(TRANSLATED)('%s -> %s', async (query, expected) => {
    await expect(translateToEnglish(query)).resolves.toBe(expected);
  });

  test.each(AS_TYPED.map(q => [q]))('%s is searched as typed', async (query) => {
    await expect(translateToEnglish(query)).resolves.toBe(query);
  });

  test('coverage of the realistic queries', async () => {
    const all = [...TRANSLATED.map(([q]) => q), ...AS_TYPED];
    const translated = (await Promise.all(all.map(q => translateToEnglish(q)))).filter((out, i) => out !== all[i]);
    expect(translated.length / all.length).toBeGreaterThanOrEqual(0.9);
  });
});
