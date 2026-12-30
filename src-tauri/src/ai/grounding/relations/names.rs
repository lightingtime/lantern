//! What the form of two names says about whether they are one person's.

use std::collections::BTreeSet;

use super::store::Relation;
use super::whose::NameLink;
use crate::ai::grounding::segment::is_cjk;

/// Forms of address in English, without their full stop.
const TITLES: [&str; 12] = [
    "Mr", "Mrs", "Ms", "Miss", "Dr", "Sir", "Lady", "Lord", "Madame", "Captain", "Colonel", "Aunt",
];

/// What stands between the parts of a foreign name in Chinese.
const DOTS: [char; 5] = ['·', '•', '‧', '・', '．'];

/// A name's title and the words after it.
pub(super) fn split_title(name: &str) -> (Option<&str>, Vec<&str>) {
    let mut words: Vec<&str> = name
        .split(|c: char| c.is_whitespace() || DOTS.contains(&c))
        .filter(|word| !word.is_empty())
        .collect();
    let title = words.first().map(|word| word.trim_end_matches('.'));
    let title = title.filter(|word| TITLES.contains(word));
    if title.is_some() {
        words.remove(0);
    }
    (title, words)
}

/// Whether two names are alike enough to ask: one is the other without its
/// title, its family name or, in Chinese, what comes before the given name;
/// or it looks like the short form of the other. A family name in common says
/// nothing.
pub(super) fn alike(a: &str, b: &str) -> bool {
    let foreign = a.contains(DOTS) || b.contains(DOTS);
    if !foreign && (a.contains(is_cjk) || b.contains(is_cjk)) {
        let (long, short) = if a.len() > b.len() { (a, b) } else { (b, a) };
        // 老葛朗台 is the father of the one called 葛朗台.
        return short.chars().count() > 1
            && long
                .strip_suffix(short)
                .is_some_and(|before| !matches!(before, "老" | "小" | "大"));
    }
    let ((title_a, a), (title_b, b)) = (split_title(a), split_title(b));
    if a.is_empty()
        || b.is_empty()
        || (title_a.is_some() && title_b.is_some() && title_a != title_b)
    {
        return false;
    }
    if a.starts_with(&b) || b.starts_with(&a) {
        return true;
    }
    if foreign {
        return false;
    }
    let ([a], [b]) = (&a[..], &b[..]) else {
        return false;
    };
    let (a, b) = (a.to_lowercase(), b.to_lowercase());
    let (long, short) = if a.len() > b.len() { (a, b) } else { (b, a) };
    // Lizzy, Elizabeth.
    let start: String = short.chars().take(3).collect();
    short.chars().count() > 3 && long.contains(&start)
}

/// Chinese family names of one character, in both scripts, and the commoner
/// ones of two. A name whose family name is not here stays apart.
const FAMILY_NAMES: &str = "\
趙赵錢钱孫孙李周吳吴鄭郑王馮冯陳陈褚衛卫蔣蒋沈韓韩楊杨朱秦尤許许何呂吕施張张孔曹嚴严華华金\
魏陶姜戚謝谢鄒邹喻柏竇窦章雲云蘇苏潘葛奚范彭郎魯鲁韋韦昌馬马苗鳳凤花方俞任袁柳酆鮑鲍史唐費\
费廉岑薛雷賀贺倪湯汤滕殷羅罗畢毕郝鄔邬安常樂乐于時时傅皮卞齊齐康伍余元卜顧顾孟黃黄穆蕭萧尹\
姚邵湛汪祁毛禹狄米貝贝明臧計计伏成戴談谈宋茅龐庞熊紀纪舒屈項项祝董梁杜阮藍蓝閔闵席季麻強强\
賈贾路婁娄危江童顏颜郭梅盛林刁鍾钟徐邱駱骆高夏蔡田樊胡凌霍虞萬万支柯管盧卢莫房裘繆缪解應应\
宗丁宣鄧邓郁單单杭洪包諸诸左石崔吉龔龚程邢裴陸陆榮荣翁荀羊惠甄封芮儲储靳段焦巴牧山谷車车侯\
全班仰秋仲伊宮寧宁仇欒栾甘武符劉刘景詹束龍龙葉叶司黎溥印懷怀蒲從从鄂索賴赖卓屠蒙池喬乔譚谭\
溫温莊庄晏柴瞿閻阎連连習习艾向古易廖耿匡文廣广東东歐欧沃越師师鞏巩聶聂晁敖冷辛饒饶曾沙養养\
豐丰關关查游竺權权蓋盖焉白簡简涂佟苟\
";
const LONG_FAMILY_NAMES: [&str; 25] = [
    "歐陽", "欧阳", "司馬", "司马", "諸葛", "诸葛", "上官", "東方", "东方", "慕容", "令狐", "皇甫",
    "獨孤", "独孤", "公孫", "公孙", "夏侯", "宇文", "尉遲", "尉迟", "長孫", "长孙", "端木", "百里",
    "南宮",
];
/// What people are called by who they are and not by name, all of it made of
/// these: 夫人, 二姐, 師父.
const CALLED_BY: &str = "\
一二三四五六七八九十大小老幼長长先生夫人太爺爷奶娘姑姐妹哥弟兄嫂嬸婶叔伯舅姨媽妈嬤嬷婆公主子女父母\
師师傅徒相丞將将軍军王帝皇后妃嬪嫔宮宫官員员外道士和尚尼僧行者聖圣魔頭头丫鬟婢僕仆君臣少侯爵郎中\
掌櫃柜店家媳婦妇親亲戚孫孙侄甥婿姥祖管事兒儿";
/// The same for offices and trades, whose characters are in names too: 太醫
/// is any of the doctors of a court.
const OFFICES: &str = "\
太醫 太医 御醫 御医 醫生 医生 醫師 医师 醫官 医官 郎中 太守 太尉 太監 太监 \
太傅 太史 太師 太师 教頭 教头 都頭 都头 教授 教師 教师 教練 教练 教主 教官 \
知府 知縣 知县 知州 知事 縣令 县令 縣長 县长 縣尉 县尉 刺史 御史 尚書 尚书 \
侍郎 侍衛 侍卫 學士 学士 進士 进士 舉人 举人 秀才 狀元 状元 探花 真人 道長 \
道长 住持 方丈 法師 法师 禪師 禅师 長老 长老 菩薩 菩萨 押司 都督 都尉 都監 \
都监 提督 提轄 提辖 總督 总督 總兵 总兵 總管 总管 巡撫 巡抚 節度 节度 校尉 \
校長 校长 參軍 参军 參將 参将 參謀 参谋 元帥 元帅 司令 司長 司长 司機 司机 \
軍師 军师 偏將 偏将 副將 副将 副官 隊長 队长 團長 团长 連長 连长 排長 排长 \
班長 班长 營長 营长 師長 师长 旅長 旅长 部長 部长 局長 局长 處長 处长 科長 \
科长 廠長 厂长 院長 院长 所長 所长 站長 站长 鎮長 镇长 鄉長 乡长 村長 村长 \
市長 市长 省長 省长 主任 主席 主管 主編 主编 書記 书记 秘書 秘书 經理 经理 \
總裁 总裁 老總 老总 董事 會長 会长 委員 委员 律師 律师 警官 警察 法官 檢察 \
检察 記者 记者 編輯 编辑 博士 院士 導師 导师 導演 导演 助理 護士 护士 工程 \
會計 会计 同志 同學 同学 書生 书生 樵夫 屠戶 屠户 裁縫 裁缝 木匠 鐵匠 铁匠 \
獵戶 猎户 捕頭 捕头 捕快 莊主 庄主 寨主 幫主 帮主 掌門 掌门 盟主 島主 岛主 \
堂主 舵主 大俠 大侠 少俠 少侠 女俠 女侠 居士 處士 处士 半仙 神仙 仙姑 仙子 \
師姑 师姑 貴人 贵人 貴妃 贵妃 昭儀 昭仪 婕妤 美人 才人 答應 答应 常在 格格 \
貝勒 贝勒 阿哥 福晉 福晋 寡婦 寡妇 相公 官人 員外 员外 財主 财主 地主 舍人 \
主簿 典史 通判 縣丞 县丞 中丞 司徒 司空 丞相 宰相 翰林 編修 编修 祭酒 監生 \
监生 解元 會元 会元 孝廉 老板 老闆 組長 组长 \
船長 船长 警長 警长 探長 探长 保長 保长 上校 中校 少校 大校 上尉 中尉 少尉 \
上將 上将 中將 中将 少將 少将 准將 准将 政委 支書 支书 統領 统领 統制 统制 總理 总理 \
總統 总统 巡檢 巡检 鏢頭 镖头 夥計 伙计 管家 保姆 司儀 廚師 厨师 畫家 画家 \
作家 詩人 诗人 商人 獄卒 狱卒 節級 节级 虞候";

fn is_called(name: &str) -> bool {
    name.chars().all(|c| CALLED_BY.contains(c)) || OFFICES.split(' ').any(|office| office == name)
}

/// Names that are one person's by their form alone, which Chinese shows
/// for sure: 黛玉 is 林黛玉, whose family name stands before the whole given
/// name, and 金釧 is 金釧兒. Not when two of the people met so far could be
/// meant, and not for what anybody may be called. Pass the rows read up to
/// one position: whoever comes later is not taken into account, because the
/// reader hasn't met them, and the answer is never saved.
pub(super) fn by_form(rows: &[Relation]) -> Vec<NameLink> {
    let names: BTreeSet<&str> = rows
        .iter()
        .flat_map(|row| [row.a_printed.as_str(), row.b_printed.as_str()])
        .collect();
    let family = |before: &str| {
        LONG_FAMILY_NAMES.contains(&before)
            || (before.chars().count() == 1 && FAMILY_NAMES.contains(before))
    };
    let mut links = Vec::new();
    for short in &names {
        if short.chars().count() != 2 || !short.chars().all(is_cjk) || is_called(short) {
            continue;
        }
        // Whatever stands before it: a family name not known here is one too.
        let longer: Vec<_> = names
            .iter()
            .filter_map(|long| Some((long, long.strip_suffix(short)?)))
            .filter(|(_, before)| !before.is_empty())
            .collect();
        if longer.len() > 1 {
            continue;
        }
        let full = longer.iter().filter(|(_, before)| family(before));
        let full = full.map(|(long, _)| long.to_string());
        let fond = ["兒", "儿"].map(|end| format!("{short}{end}"));
        let fond = fond.into_iter().filter(|name| names.contains(&**name));
        links.extend(full.chain(fond).map(|name| NameLink {
            a: name,
            b: short.to_string(),
            taught: false,
        }));
    }
    links
}

#[cfg(test)]
#[path = "names_tests.rs"]
mod tests;
