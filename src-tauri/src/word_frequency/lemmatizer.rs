//! Lightweight, deterministic, zero-dependency English lemmatizer.
//!
//! Combines a compact table of ~400 high-frequency irregular English verb,
//! noun, and adjective forms with Morphy-style orthographic suffix rules
//! (plurals, past tense / participles, gerunds, comparatives / superlatives).
//! Lookups allocate only the small candidate list and complete in microseconds.

use std::collections::HashMap;
use std::sync::OnceLock;

/// `(inflected_form, lemma)` pairs covering common irregular English verbs
/// (including productive prefixed stems), irregular nouns, irregular
/// comparatives/superlatives, and `-ying` → `-ie` verbs. Homographs that can
/// legitimately map to more than one lemma (e.g. `leaves` → `leaf` / `leave`,
/// `lives` → `life` / `live`, `axes` → `axis` / `axe`, `bases` → `basis` / `base`)
/// appear once per lemma in priority order.
const IRREGULAR_PAIRS: &[(&str, &str)] = &[
    // --- Irregular verbs ----------------------------------------------------
    ("abode", "abide"),
    ("am", "be"),
    ("are", "be"),
    ("arisen", "arise"),
    ("arose", "arise"),
    ("ate", "eat"),
    ("awoke", "awake"),
    ("awoken", "awake"),
    ("bade", "bid"),
    ("beaten", "beat"),
    ("became", "become"),
    ("been", "be"),
    ("befallen", "befall"),
    ("befell", "befall"),
    ("began", "begin"),
    ("begot", "beget"),
    ("begotten", "beget"),
    ("begun", "begin"),
    ("beheld", "behold"),
    ("being", "be"),
    ("bent", "bend"),
    ("bereft", "bereave"),
    ("besought", "beseech"),
    ("bespoke", "bespeak"),
    ("bespoken", "bespeak"),
    ("bidden", "bid"),
    ("bit", "bite"),
    ("bitten", "bite"),
    ("bled", "bleed"),
    ("blew", "blow"),
    ("blown", "blow"),
    ("bore", "bear"),
    ("born", "bear"),
    ("borne", "bear"),
    ("bought", "buy"),
    ("bound", "bind"),
    ("bred", "breed"),
    ("broke", "break"),
    ("broken", "break"),
    ("brought", "bring"),
    ("built", "build"),
    ("burnt", "burn"),
    ("came", "come"),
    ("caught", "catch"),
    ("chid", "chide"),
    ("chidden", "chide"),
    ("chose", "choose"),
    ("chosen", "choose"),
    ("clad", "clothe"),
    ("cleft", "cleave"),
    ("clove", "cleave"),
    ("cloven", "cleave"),
    ("clung", "cling"),
    ("could", "can"),
    ("crept", "creep"),
    ("dealt", "deal"),
    ("did", "do"),
    ("does", "do"),
    ("done", "do"),
    ("drank", "drink"),
    ("drawn", "draw"),
    ("dreamt", "dream"),
    ("drew", "draw"),
    ("driven", "drive"),
    ("drove", "drive"),
    ("drunk", "drink"),
    ("drunken", "drink"),
    ("dug", "dig"),
    ("dwelt", "dwell"),
    ("dying", "die"),
    ("eaten", "eat"),
    ("fallen", "fall"),
    ("fed", "feed"),
    ("fell", "fall"),
    ("felt", "feel"),
    ("fled", "flee"),
    ("flew", "fly"),
    ("flown", "fly"),
    ("flung", "fling"),
    ("forbad", "forbid"),
    ("forbade", "forbid"),
    ("forbidden", "forbid"),
    ("forbore", "forbear"),
    ("forborne", "forbear"),
    ("foregone", "forego"),
    ("foresaw", "foresee"),
    ("foreseen", "foresee"),
    ("foretold", "foretell"),
    ("forewent", "forego"),
    ("forgave", "forgive"),
    ("forgiven", "forgive"),
    ("forgot", "forget"),
    ("forgotten", "forget"),
    ("forsaken", "forsake"),
    ("forsook", "forsake"),
    ("fought", "fight"),
    ("found", "find"),
    ("froze", "freeze"),
    ("frozen", "freeze"),
    ("gave", "give"),
    ("gilt", "gild"),
    ("girt", "gird"),
    ("given", "give"),
    ("goes", "go"),
    ("gone", "go"),
    ("got", "get"),
    ("gotten", "get"),
    ("graven", "grave"),
    ("grew", "grow"),
    ("ground", "grind"),
    ("grown", "grow"),
    ("had", "have"),
    ("has", "have"),
    ("heard", "hear"),
    ("held", "hold"),
    ("hewn", "hew"),
    ("hid", "hide"),
    ("hidden", "hide"),
    ("hung", "hang"),
    ("is", "be"),
    ("kept", "keep"),
    ("knelt", "kneel"),
    ("knew", "know"),
    ("known", "know"),
    ("laden", "lade"),
    ("laid", "lay"),
    ("lain", "lie"),
    ("lay", "lie"),
    ("leant", "lean"),
    ("leapt", "leap"),
    ("learnt", "learn"),
    ("led", "lead"),
    ("left", "leave"),
    ("lent", "lend"),
    ("lit", "light"),
    ("lost", "lose"),
    ("lying", "lie"),
    ("made", "make"),
    ("meant", "mean"),
    ("met", "meet"),
    ("might", "may"),
    ("misgave", "misgive"),
    ("misgiven", "misgive"),
    ("misheard", "mishear"),
    ("mislaid", "mislay"),
    ("misled", "mislead"),
    ("mistaken", "mistake"),
    ("mistook", "mistake"),
    ("misunderstood", "misunderstand"),
    ("molten", "melt"),
    ("mown", "mow"),
    ("outdid", "outdo"),
    ("outdone", "outdo"),
    ("outgone", "outgo"),
    ("outgrew", "outgrow"),
    ("outgrown", "outgrow"),
    ("outlying", "outlie"),
    ("outran", "outrun"),
    ("outsold", "outsell"),
    ("outwent", "outgo"),
    ("overate", "overeat"),
    ("overcame", "overcome"),
    ("overdid", "overdo"),
    ("overdone", "overdo"),
    ("overeaten", "overeat"),
    ("overgrew", "overgrow"),
    ("overgrown", "overgrow"),
    ("overheard", "overhear"),
    ("overhung", "overhang"),
    ("overlaid", "overlay"),
    ("overlying", "overlie"),
    ("overpaid", "overpay"),
    ("overran", "overrun"),
    ("overridden", "override"),
    ("overrode", "override"),
    ("oversaw", "oversee"),
    ("overseen", "oversee"),
    ("overshot", "overshoot"),
    ("overslept", "oversleep"),
    ("overspent", "overspend"),
    ("overtaken", "overtake"),
    ("overthrew", "overthrow"),
    ("overthrown", "overthrow"),
    ("overtook", "overtake"),
    ("overwritten", "overwrite"),
    ("overwrote", "overwrite"),
    ("paid", "pay"),
    ("partaken", "partake"),
    ("partook", "partake"),
    ("pent", "pen"),
    ("prepaid", "prepay"),
    ("proven", "prove"),
    ("ran", "run"),
    ("rang", "ring"),
    ("rebound", "rebind"),
    ("rebuilt", "rebuild"),
    ("remade", "remake"),
    ("rent", "rend"),
    ("repaid", "repay"),
    ("resold", "resell"),
    ("retaken", "retake"),
    ("retold", "retell"),
    ("retook", "retake"),
    ("rewound", "rewind"),
    ("rewritten", "rewrite"),
    ("rewrote", "rewrite"),
    ("ridden", "ride"),
    ("risen", "rise"),
    ("riven", "rive"),
    ("rode", "ride"),
    ("rose", "rise"),
    ("rotten", "rot"),
    ("rung", "ring"),
    ("said", "say"),
    ("sang", "sing"),
    ("sank", "sink"),
    ("sat", "sit"),
    ("saw", "see"),
    ("sawn", "saw"),
    ("seen", "see"),
    ("sent", "send"),
    ("sewn", "sew"),
    ("shaken", "shake"),
    ("shaven", "shave"),
    ("shod", "shoe"),
    ("shone", "shine"),
    ("shook", "shake"),
    ("shorn", "shear"),
    ("shot", "shoot"),
    ("should", "shall"),
    ("shown", "show"),
    ("shrank", "shrink"),
    ("shriven", "shrive"),
    ("shrove", "shrive"),
    ("shrunk", "shrink"),
    ("shrunken", "shrink"),
    ("slain", "slay"),
    ("slept", "sleep"),
    ("slew", "slay"),
    ("slid", "slide"),
    ("slung", "sling"),
    ("slunk", "slink"),
    ("smelt", "smell"),
    ("smitten", "smite"),
    ("smote", "smite"),
    ("sold", "sell"),
    ("sought", "seek"),
    ("sown", "sow"),
    ("spat", "spit"),
    ("sped", "speed"),
    ("spelt", "spell"),
    ("spent", "spend"),
    ("spilt", "spill"),
    ("spoilt", "spoil"),
    ("spoke", "speak"),
    ("spoken", "speak"),
    ("sprang", "spring"),
    ("sprung", "spring"),
    ("spun", "spin"),
    ("stank", "stink"),
    ("stole", "steal"),
    ("stolen", "steal"),
    ("stood", "stand"),
    ("strewn", "strew"),
    ("stricken", "strike"),
    ("striven", "strive"),
    ("strode", "stride"),
    ("strove", "strive"),
    ("strown", "strow"),
    ("struck", "strike"),
    ("strung", "string"),
    ("stuck", "stick"),
    ("stung", "sting"),
    ("stunk", "stink"),
    ("sung", "sing"),
    ("sunk", "sink"),
    ("sunken", "sink"),
    ("swam", "swim"),
    ("swept", "sweep"),
    ("swollen", "swell"),
    ("swore", "swear"),
    ("sworn", "swear"),
    ("swum", "swim"),
    ("swung", "swing"),
    ("taken", "take"),
    ("taught", "teach"),
    ("thought", "think"),
    ("threw", "throw"),
    ("thriven", "thrive"),
    ("throve", "thrive"),
    ("thrown", "throw"),
    ("told", "tell"),
    ("took", "take"),
    ("tore", "tear"),
    ("torn", "tear"),
    ("trod", "tread"),
    ("trodden", "tread"),
    ("tying", "tie"),
    ("unbent", "unbend"),
    ("unbound", "unbind"),
    ("undergone", "undergo"),
    ("underlaid", "underlay"),
    ("underlying", "underlie"),
    ("underpaid", "underpay"),
    ("understood", "understand"),
    ("undertaken", "undertake"),
    ("undertook", "undertake"),
    ("underwent", "undergo"),
    ("underwritten", "underwrite"),
    ("underwrote", "underwrite"),
    ("undid", "undo"),
    ("undone", "undo"),
    ("unmade", "unmake"),
    ("unstuck", "unstick"),
    ("untying", "untie"),
    ("unwound", "unwind"),
    ("upheld", "uphold"),
    ("vying", "vie"),
    ("was", "be"),
    ("went", "go"),
    ("wept", "weep"),
    ("were", "be"),
    ("withdrawn", "withdraw"),
    ("withdrew", "withdraw"),
    ("withheld", "withhold"),
    ("withstood", "withstand"),
    ("woke", "wake"),
    ("woken", "wake"),
    ("won", "win"),
    ("wore", "wear"),
    ("worn", "wear"),
    ("would", "will"),
    ("wound", "wind"),
    ("wove", "weave"),
    ("woven", "weave"),
    ("written", "write"),
    ("wrote", "write"),
    ("wrought", "work"),
    ("wrung", "wring"),
    // --- Irregular nouns ----------------------------------------------------
    ("addenda", "addendum"),
    ("alumnae", "alumna"),
    ("alumni", "alumnus"),
    ("analyses", "analysis"),
    ("antennae", "antenna"),
    ("apices", "apex"),
    ("appendices", "appendix"),
    ("automata", "automaton"),
    ("axes", "axis"),
    ("axes", "axe"),
    ("bacteria", "bacterium"),
    ("barefeet", "barefoot"),
    ("bases", "basis"),
    ("bases", "base"),
    ("beaux", "beau"),
    ("bookshelves", "bookshelf"),
    ("brethren", "brother"),
    ("bureaux", "bureau"),
    ("buses", "bus"),
    ("businessmen", "businessman"),
    ("cacti", "cactus"),
    ("calves", "calf"),
    ("chairmen", "chairman"),
    ("chateaux", "chateau"),
    ("cherubim", "cherub"),
    ("children", "child"),
    ("clergymen", "clergyman"),
    ("codices", "codex"),
    ("corpora", "corpus"),
    ("countrymen", "countryman"),
    ("craftsmen", "craftsman"),
    ("crises", "crisis"),
    ("criteria", "criterion"),
    ("curricula", "curriculum"),
    ("data", "datum"),
    ("diagnoses", "diagnosis"),
    ("dice", "die"),
    ("dormice", "dormouse"),
    ("dwarves", "dwarf"),
    ("ellipses", "ellipsis"),
    ("elves", "elf"),
    ("englishmen", "englishman"),
    ("errata", "erratum"),
    ("eyeteeth", "eyetooth"),
    ("feet", "foot"),
    ("fieldmice", "fieldmouse"),
    ("firemen", "fireman"),
    ("fishermen", "fisherman"),
    ("foci", "focus"),
    ("forefeet", "forefoot"),
    ("formulae", "formula"),
    ("frenchmen", "frenchman"),
    ("fungi", "fungus"),
    ("gases", "gas"),
    ("geese", "goose"),
    ("genera", "genus"),
    ("gentlemen", "gentleman"),
    ("godchildren", "godchild"),
    ("graffiti", "graffito"),
    ("grandchildren", "grandchild"),
    ("gunmen", "gunman"),
    ("halves", "half"),
    ("henchmen", "henchman"),
    ("hooves", "hoof"),
    ("horsemen", "horseman"),
    ("housewives", "housewife"),
    ("hypotheses", "hypothesis"),
    ("indices", "index"),
    ("jackknives", "jackknife"),
    ("kinsmen", "kinsman"),
    ("knives", "knife"),
    ("larvae", "larva"),
    ("lawmen", "lawman"),
    ("laymen", "layman"),
    ("leaves", "leaf"),
    ("leaves", "leave"),
    ("libretti", "libretto"),
    ("lice", "louse"),
    ("lives", "life"),
    ("lives", "live"),
    ("loaves", "loaf"),
    ("madmen", "madman"),
    ("marksmen", "marksman"),
    ("matrices", "matrix"),
    ("media", "medium"),
    ("memoranda", "memorandum"),
    ("men", "man"),
    ("metamorphoses", "metamorphosis"),
    ("mice", "mouse"),
    ("midshipmen", "midshipman"),
    ("midwives", "midwife"),
    ("milkmen", "milkman"),
    ("millennia", "millennium"),
    ("nebulae", "nebula"),
    ("neuroses", "neurosis"),
    ("noblemen", "nobleman"),
    ("nuclei", "nucleus"),
    ("oarsmen", "oarsman"),
    ("oases", "oasis"),
    ("ourselves", "ourself"),
    ("oxen", "ox"),
    ("paparazzi", "paparazzo"),
    ("parentheses", "parenthesis"),
    ("pence", "penny"),
    ("penknives", "penknife"),
    ("people", "person"),
    ("phenomena", "phenomenon"),
    ("plateaux", "plateau"),
    ("ploughmen", "ploughman"),
    ("pocketknives", "pocketknife"),
    ("policemen", "policeman"),
    ("postmen", "postman"),
    ("prognoses", "prognosis"),
    ("psychoses", "psychosis"),
    ("radii", "radius"),
    ("salesmen", "salesman"),
    ("scarves", "scarf"),
    ("schoolchildren", "schoolchild"),
    ("seamen", "seaman"),
    ("selves", "self"),
    ("seraphim", "seraph"),
    ("servicemen", "serviceman"),
    ("sheaves", "sheaf"),
    ("shelves", "shelf"),
    ("showmen", "showman"),
    ("snowmen", "snowman"),
    ("spokesmen", "spokesman"),
    ("sportsmen", "sportsman"),
    ("statesmen", "statesman"),
    ("stepchildren", "stepchild"),
    ("stimuli", "stimulus"),
    ("strata", "stratum"),
    ("stuntmen", "stuntman"),
    ("syllabi", "syllabus"),
    ("symposia", "symposium"),
    ("synopses", "synopsis"),
    ("syntheses", "synthesis"),
    ("tableaux", "tableau"),
    ("teeth", "tooth"),
    ("themselves", "themself"),
    ("theses", "thesis"),
    ("thieves", "thief"),
    ("titmice", "titmouse"),
    ("tradesmen", "tradesman"),
    ("tribesmen", "tribesman"),
    ("vertebrae", "vertebra"),
    ("vertices", "vertex"),
    ("virtuosi", "virtuoso"),
    ("vortices", "vortex"),
    ("watchmen", "watchman"),
    ("werewolves", "werewolf"),
    ("wharves", "wharf"),
    ("wives", "wife"),
    ("wolves", "wolf"),
    ("women", "woman"),
    ("woodsmen", "woodsman"),
    ("workmen", "workman"),
    ("yeomen", "yeoman"),
    ("yourselves", "yourself"),
    // --- Irregular adjectives & adverbs -------------------------------------
    ("best", "good"),
    ("best", "well"),
    ("better", "good"),
    ("better", "well"),
    ("elder", "old"),
    ("eldest", "old"),
    ("farther", "far"),
    ("farthest", "far"),
    ("foremost", "fore"),
    ("former", "fore"),
    ("further", "far"),
    ("furthest", "far"),
    ("inner", "in"),
    ("innermost", "in"),
    ("least", "little"),
    ("less", "little"),
    ("lesser", "little"),
    ("more", "much"),
    ("more", "many"),
    ("most", "much"),
    ("most", "many"),
    ("outer", "out"),
    ("outermost", "out"),
    ("upper", "up"),
    ("uppermost", "up"),
    ("utmost", "out"),
    ("worse", "bad"),
    ("worse", "ill"),
    ("worst", "bad"),
    ("worst", "ill"),
];

/// English base words whose spelling genuinely ends in a doubled consonant
/// outside `ll`/`ss`/`ff`/`zz` (so `adding` prefers `add` over `ad`, and
/// `butting` prefers `butt` over `but`).
const DOUBLE_END_ROOTS: &[&str] = &[
    "add", "butt", "ebb", "egg", "err", "inn", "mitt", "mutt", "odd", "purr", "putt", "whirr",
];

fn irregular_to_lemmas() -> &'static HashMap<&'static str, Vec<&'static str>> {
    static MAP: OnceLock<HashMap<&'static str, Vec<&'static str>>> = OnceLock::new();
    MAP.get_or_init(|| {
        let mut map: HashMap<&'static str, Vec<&'static str>> = HashMap::new();
        for &(inflection, lemma) in IRREGULAR_PAIRS {
            let entry = map.entry(inflection).or_default();
            if !entry.contains(&lemma) {
                entry.push(lemma);
            }
        }
        map
    })
}

fn lemma_to_irregulars() -> &'static HashMap<&'static str, Vec<&'static str>> {
    static MAP: OnceLock<HashMap<&'static str, Vec<&'static str>>> = OnceLock::new();
    MAP.get_or_init(|| {
        let mut map: HashMap<&'static str, Vec<&'static str>> = HashMap::new();
        for &(inflection, lemma) in IRREGULAR_PAIRS {
            let entry = map.entry(lemma).or_default();
            if !entry.contains(&inflection) {
                entry.push(inflection);
            }
        }
        map
    })
}

fn is_vowel(b: u8) -> bool {
    matches!(b, b'a' | b'e' | b'i' | b'o' | b'u')
}

fn is_consonant(b: u8) -> bool {
    b.is_ascii_lowercase() && !is_vowel(b)
}

fn is_natural_double_final(b: u8) -> bool {
    matches!(b, b'l' | b's' | b'f' | b'z')
}

fn is_double_end_root(stem: &str) -> bool {
    DOUBLE_END_ROOTS.contains(&stem)
}

/// True when `stem` is shaped like a word that dropped a silent `-e` before
/// `-ing` / `-ed` / `-er` / `-est` (e.g. `writh` → `writhe`, `hesitat` →
/// `hesitate`, `hop` → `hope`, `danc` → `dance`, `solv` → `solve`,
/// `handl` → `handle`, `argu` → `argue`, `judg` → `judge`, `larg` → `large`).
fn prefers_silent_e(stem: &str) -> bool {
    let bytes = stem.as_bytes();
    let len = bytes.len();
    if len < 2 {
        return false;
    }
    let last = bytes[len - 1];
    let prev = bytes[len - 2];

    if matches!(last, b'c' | b'v' | b'z' | b'u') && !(last == b'z' && prev == b'z') {
        return true;
    }
    if matches!(
        (prev, last),
        (b'd', b'g') | (b'r', b'g') | (b'n', b'c') | (b'r', b'c') | (b'n', b's') | (b'r', b's')
    ) {
        return true;
    }
    // Syllabic `-le` stems (`handl` → `handle`, `settl` → `settle`, `simpl` → `simple`),
    // excluding `ll`, `rl` (`curl`), `wl` (`crawl`), and `yl`.
    if last == b'l'
        && matches!(
            prev,
            b'b' | b'c' | b'd' | b'f' | b'g' | b'k' | b'p' | b's' | b't' | b'z'
        )
    {
        return true;
    }
    // `<vowel>th` stems like `writh` (`writhe`), `breath` (`breathe`), `bath` (`bathe`).
    if len >= 3 && prev == b't' && last == b'h' && is_vowel(bytes[len - 3]) {
        return true;
    }
    // Single-vowel + single-consonant ending (not `w`, `x`, `y`): an un-doubled
    // consonant before `-ing`/`-ed`/`-er`/`-est` almost always marks a dropped `-e`
    // (`hoping` → `hope`, `hesitated` → `hesitate`, `dining` → `dine`).
    if is_consonant(last) && !matches!(last, b'w'..=b'y') && is_vowel(prev) {
        let preceded_by_vowel = len >= 3 && is_vowel(bytes[len - 3]);
        if !preceded_by_vowel {
            return true;
        }
    }
    false
}

/// True when `lemma` ends in a short single-vowel + single-consonant pattern
/// that doubles before `-ed` / `-ing` / `-er` / `-est` (e.g. `run`, `stop`,
/// `big`, `plan`).
fn ends_with_doubleable_cvc(lemma: &str) -> bool {
    let bytes = lemma.as_bytes();
    let len = bytes.len();
    if len < 3 {
        return false;
    }
    let c2 = bytes[len - 1];
    let v = bytes[len - 2];
    let c1 = bytes[len - 3];
    is_consonant(c2) && !matches!(c2, b'w'..=b'y') && is_vowel(v) && is_consonant(c1)
}

fn push_unique(out: &mut Vec<String>, candidate: String) {
    if !candidate.is_empty() && !out.contains(&candidate) {
        out.push(candidate);
    }
}

fn push_stem_variants(out: &mut Vec<String>, stem: &str) {
    if stem.len() < 2 {
        return;
    }
    let bytes = stem.as_bytes();
    let last = bytes[bytes.len() - 1];
    let prev = bytes[bytes.len() - 2];

    // Doubled consonant (e.g. `runn` → `run`, `stopp` → `stop`, `travell` → `travel`).
    if is_consonant(last) && last == prev && stem.len() >= 3 {
        let undoubled = &stem[..stem.len() - 1];
        if is_natural_double_final(last) || is_double_end_root(stem) {
            push_unique(out, stem.to_string());
            push_unique(out, undoubled.to_string());
        } else {
            push_unique(out, undoubled.to_string());
            push_unique(out, stem.to_string());
        }
        return;
    }

    if prefers_silent_e(stem) {
        push_unique(out, format!("{stem}e"));
        push_unique(out, stem.to_string());
    } else {
        push_unique(out, stem.to_string());
        if is_consonant(last) && !matches!(last, b'w'..=b'y') {
            push_unique(out, format!("{stem}e"));
        }
    }
}

fn collect_bare_lemmas(bare: &str, out: &mut Vec<String>) {
    if bare.len() < 2 || !bare.bytes().all(|b| b.is_ascii_lowercase()) {
        return;
    }

    if let Some(lemmas) = irregular_to_lemmas().get(bare) {
        for &lemma in lemmas {
            push_unique(out, lemma.to_string());
        }
        return;
    }

    // --- Plurals & 3rd-person singular (-s / -es / -ies / -ves) -------------
    if let Some(stem) = bare.strip_suffix("ies") {
        if bare.len() == 4 {
            push_unique(out, format!("{stem}ie"));
        } else if stem.len() >= 2 {
            push_unique(out, format!("{stem}y"));
            push_unique(out, bare[..bare.len() - 1].to_string());
        }
    } else if let Some(stem) = bare.strip_suffix("ices") {
        if stem.len() >= 2 {
            push_unique(out, format!("{stem}ex"));
            push_unique(out, format!("{stem}ix"));
            push_unique(out, bare[..bare.len() - 1].to_string());
        }
    } else if let Some(stem) = bare.strip_suffix("ves") {
        if stem.len() >= 2 {
            push_unique(out, bare[..bare.len() - 1].to_string());
            push_unique(out, format!("{stem}f"));
            push_unique(out, format!("{stem}fe"));
        }
    } else if bare.ends_with("shes")
        || bare.ends_with("ches")
        || bare.ends_with("xes")
        || bare.ends_with("sses")
        || bare.ends_with("zzes")
        || bare.ends_with("oes")
    {
        let stem = &bare[..bare.len() - 2];
        if stem.len() >= 2 {
            push_unique(out, stem.to_string());
            if stem.ends_with("zz") && stem.len() >= 3 && !is_double_end_root(stem) {
                push_unique(out, stem[..stem.len() - 1].to_string());
            }
            push_unique(out, bare[..bare.len() - 1].to_string());
        }
    } else if let Some(stem) = bare.strip_suffix("es") {
        if bare.len() >= 4 {
            push_unique(out, bare[..bare.len() - 1].to_string());
            if stem.len() >= 2 && matches!(stem.as_bytes().last(), Some(b's' | b'z')) {
                push_unique(out, stem.to_string());
                if bare.ends_with("ses") && bare.len() >= 5 {
                    push_unique(out, format!("{stem}is"));
                }
            }
        }
    } else if let Some(stem) = bare.strip_suffix('s') {
        if bare.len() >= 3 && !bare.ends_with("ss") && !bare.ends_with("ous") {
            push_unique(out, stem.to_string());
        }
    }

    // --- Past tense & past participle (-ed / -ied / -cked) ------------------
    if let Some(stem) = bare.strip_suffix("ied") {
        if bare.len() == 4 {
            push_unique(out, format!("{stem}ie"));
        } else if stem.len() >= 2 {
            push_unique(out, format!("{stem}y"));
            push_unique(out, bare[..bare.len() - 1].to_string());
        }
    } else if bare.ends_with("cked") && bare.len() >= 6 {
        push_unique(out, bare[..bare.len() - 2].to_string());
        push_unique(out, bare[..bare.len() - 3].to_string());
    } else if let Some(stem) = bare.strip_suffix("ed") {
        if bare.len() >= 4 {
            push_stem_variants(out, stem);
        }
    }

    // --- Present participle / gerund (-ing / -cking) ------------------------
    if bare.ends_with("cking") && bare.len() >= 7 {
        push_unique(out, bare[..bare.len() - 3].to_string());
        push_unique(out, bare[..bare.len() - 4].to_string());
    } else if let Some(stem) = bare.strip_suffix("ing") {
        if bare.len() >= 5 {
            push_stem_variants(out, stem);
        }
    }

    // --- Comparative & superlative (-ier / -iest / -er / -est) --------------
    if let Some(stem) = bare.strip_suffix("ier") {
        if bare.len() >= 5 {
            push_unique(out, format!("{stem}y"));
        }
    } else if let Some(stem) = bare.strip_suffix("iest") {
        if bare.len() >= 6 {
            push_unique(out, format!("{stem}y"));
        }
    } else if let Some(stem) = bare.strip_suffix("er") {
        if bare.len() >= 5 {
            push_stem_variants(out, stem);
        }
    } else if let Some(stem) = bare.strip_suffix("est") {
        if bare.len() >= 5 {
            push_stem_variants(out, stem);
        }
    }
}

/// Returns ordered, deduplicated lemma candidates for `word`, starting with
/// the lowercased word itself followed by the highest-confidence English base
/// forms. Non-ASCII or multi-word inputs return only the normalized input.
pub fn lemma_candidates(word: &str) -> Vec<String> {
    let trimmed = word.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    let normalized = trimmed
        .replace(['\u{2019}', '\u{2018}'], "'")
        .to_ascii_lowercase();
    let mut out = vec![normalized.clone()];

    let bare = normalized
        .strip_suffix("'s")
        .or_else(|| normalized.strip_suffix('\''))
        .unwrap_or(&normalized);
    if bare != normalized {
        push_unique(&mut out, bare.to_string());
    }
    collect_bare_lemmas(bare, &mut out);
    out
}

/// Returns ordered, deduplicated inflected forms of `lemma` (excluding `lemma`
/// itself): irregular forms from the built-in table first, then productive
/// regular English inflections.
pub fn inflections_of(lemma: &str) -> Vec<String> {
    let base = lemma.trim().to_ascii_lowercase();
    if base.len() < 2 || !base.bytes().all(|b| b.is_ascii_lowercase()) {
        return Vec::new();
    }
    let mut out = Vec::new();
    let mut push = |form: String| {
        if !form.is_empty() && form != base && !out.contains(&form) {
            out.push(form);
        }
    };

    if let Some(irregulars) = lemma_to_irregulars().get(base.as_str()) {
        for &form in irregulars {
            push(form.to_string());
        }
    }

    let bytes = base.as_bytes();
    let last = bytes[bytes.len() - 1];
    let prev = bytes[bytes.len() - 2];

    // Plural / 3rd-person singular.
    if last == b'y' && is_consonant(prev) {
        let stem = &base[..base.len() - 1];
        push(format!("{stem}ies"));
    } else if matches!(last, b's' | b'x' | b'z')
        || base.ends_with("ch")
        || base.ends_with("sh")
        || (last == b'o' && is_consonant(prev))
    {
        push(format!("{base}es"));
        if last == b'o' {
            push(format!("{base}s"));
        }
    } else {
        push(format!("{base}s"));
    }

    let doubleable = ends_with_doubleable_cvc(&base);

    // Past tense / past participle.
    if last == b'y' && is_consonant(prev) {
        let stem = &base[..base.len() - 1];
        push(format!("{stem}ied"));
    } else if last == b'e' {
        push(format!("{base}d"));
    } else if base.ends_with("ic") {
        push(format!("{base}ked"));
    } else {
        if doubleable {
            push(format!("{base}{}ed", last as char));
        }
        push(format!("{base}ed"));
    }

    // Present participle / gerund.
    if base.ends_with("ie") {
        push(format!("{}ying", &base[..base.len() - 2]));
    } else if last == b'e'
        && !base.ends_with("ee")
        && !base.ends_with("ye")
        && !base.ends_with("oe")
    {
        push(format!("{}ing", &base[..base.len() - 1]));
    } else if base.ends_with("ic") {
        push(format!("{base}king"));
    } else {
        if doubleable {
            push(format!("{base}{}ing", last as char));
        }
        push(format!("{base}ing"));
    }

    // Comparative / superlative.
    if last == b'y' && is_consonant(prev) {
        let stem = &base[..base.len() - 1];
        push(format!("{stem}ier"));
        push(format!("{stem}iest"));
    } else if last == b'e' {
        push(format!("{base}r"));
        push(format!("{base}st"));
    } else {
        if doubleable {
            push(format!("{base}{}er", last as char));
            push(format!("{base}{}est", last as char));
        }
        push(format!("{base}er"));
        push(format!("{base}est"));
    }

    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::Db;
    use tempfile::TempDir;

    #[test]
    fn irregular_verbs_resolve_to_their_base_lemma() {
        let cases = [
            ("ran", "run"),
            ("swollen", "swell"),
            ("written", "write"),
            ("spoken", "speak"),
            ("taken", "take"),
            ("went", "go"),
            ("gone", "go"),
            ("bought", "buy"),
            ("caught", "catch"),
            ("taught", "teach"),
            ("fought", "fight"),
            ("thought", "think"),
            ("understood", "understand"),
            ("forgave", "forgive"),
            ("forgiven", "forgive"),
            ("overcame", "overcome"),
            ("withdrawn", "withdraw"),
            ("dying", "die"),
            ("lying", "lie"),
        ];
        for (word, expected) in cases {
            let candidates = lemma_candidates(word);
            assert_eq!(candidates[0], word, "original word comes first for {word}");
            assert_eq!(
                candidates.get(1).map(String::as_str),
                Some(expected),
                "unexpected primary lemma for {word}: {candidates:?}"
            );
        }
    }

    #[test]
    fn irregular_nouns_and_adjectives_resolve_cleanly() {
        let cases = [
            ("men", "man"),
            ("women", "woman"),
            ("children", "child"),
            ("mice", "mouse"),
            ("teeth", "tooth"),
            ("feet", "foot"),
            ("geese", "goose"),
            ("knives", "knife"),
            ("wolves", "wolf"),
            ("criteria", "criterion"),
            ("phenomena", "phenomenon"),
            ("analyses", "analysis"),
            ("better", "good"),
            ("best", "good"),
            ("worse", "bad"),
            ("worst", "bad"),
        ];
        for (word, expected) in cases {
            let candidates = lemma_candidates(word);
            assert_eq!(
                candidates.get(1).map(String::as_str),
                Some(expected),
                "unexpected primary lemma for {word}: {candidates:?}"
            );
        }
        assert!(lemma_candidates("leaves").contains(&"leaf".to_string()));
        assert!(lemma_candidates("leaves").contains(&"leave".to_string()));
        assert!(lemma_candidates("lives").contains(&"life".to_string()));
        assert!(lemma_candidates("lives").contains(&"live".to_string()));
    }

    #[test]
    fn regular_morphy_rules_cover_doubling_silent_e_ies_and_comparatives() {
        let cases = [
            ("running", "run"),
            ("stopped", "stop"),
            ("tarring", "tar"),
            ("writhing", "writhe"),
            ("hesitated", "hesitate"),
            ("spied", "spy"),
            ("spies", "spy"),
            ("resigned", "resign"),
            ("quarrying", "quarry"),
            ("adding", "add"),
            ("singing", "sing"),
            ("hoping", "hope"),
            ("hopping", "hop"),
            ("picked", "pick"),
            ("happier", "happy"),
            ("happiest", "happy"),
            ("bigger", "big"),
            ("biggest", "big"),
            ("wider", "wide"),
            ("largest", "large"),
            ("boxes", "box"),
            ("watches", "watch"),
            ("wishes", "wish"),
        ];
        for (word, expected) in cases {
            let candidates = lemma_candidates(word);
            assert_eq!(
                candidates.get(1).map(String::as_str),
                Some(expected),
                "unexpected primary lemma for {word}: {candidates:?}"
            );
        }
        assert!(lemma_candidates("panicked").contains(&"panic".to_string()));
        assert!(lemma_candidates("travelling").contains(&"travel".to_string()));
        assert!(lemma_candidates("bookshelves").contains(&"bookshelf".to_string()));
    }

    #[test]
    fn candidates_are_deduplicated_and_non_english_inputs_stay_untouched() {
        assert!(lemma_candidates("   ").is_empty());
        assert_eq!(lemma_candidates("银行"), vec!["银行"]);
        assert_eq!(lemma_candidates("look up"), vec!["look up"]);
        let cands = lemma_candidates("Writhing");
        assert_eq!(cands[0], "writhing");
        assert_eq!(cands[1], "writhe");
        let unique: std::collections::HashSet<_> = cands.iter().collect();
        assert_eq!(unique.len(), cands.len());
    }

    #[test]
    fn inflections_of_includes_irregular_and_regular_forms() {
        let go = inflections_of("go");
        assert!(go.contains(&"went".to_string()));
        assert!(go.contains(&"gone".to_string()));
        assert!(go.contains(&"goes".to_string()));
        assert!(go.contains(&"going".to_string()));
        assert!(!go.contains(&"go".to_string()));

        let swell = inflections_of("swell");
        assert!(swell.contains(&"swollen".to_string()));
        assert!(swell.contains(&"swelled".to_string()));

        let resign = inflections_of("resign");
        assert!(resign.contains(&"resigned".to_string()));
        assert!(resign.contains(&"resigning".to_string()));
        assert!(resign.contains(&"resigns".to_string()));

        let spy = inflections_of("spy");
        assert!(spy.contains(&"spied".to_string()));
        assert!(spy.contains(&"spies".to_string()));

        let knife = inflections_of("knife");
        assert!(knife.contains(&"knives".to_string()));

        let stop = inflections_of("stop");
        assert!(stop.contains(&"stopped".to_string()));
        assert!(stop.contains(&"stopping".to_string()));

        let writhe = inflections_of("writhe");
        assert!(writhe.contains(&"writhing".to_string()));
        assert!(writhe.contains(&"writhed".to_string()));
    }

    #[test]
    fn irregular_table_is_reasonably_sized_and_has_no_duplicate_pairs() {
        assert!(
            IRREGULAR_PAIRS.len() >= 350,
            "expected >= 350 irregular pairs, got {}",
            IRREGULAR_PAIRS.len()
        );
        let mut seen = std::collections::HashSet::new();
        for &(inflection, lemma) in IRREGULAR_PAIRS {
            assert_ne!(inflection, lemma, "self-mapping for {inflection}");
            assert!(
                seen.insert((inflection, lemma)),
                "duplicate pair ({inflection}, {lemma})"
            );
        }
    }

    #[test]
    fn word_frequency_falls_back_to_deterministic_lemmatizer_without_word_forms() {
        let dir = TempDir::new().unwrap();
        let db = Db::init(dir.path()).unwrap();

        // Both "quarrying" and "tarring" are absent from english-fiction.tsv,
        // and the word_forms table is completely empty — the built-in
        // lemmatizer must resolve them to "quarry" and "tar".
        let quarry = super::super::lookup(&db, "quarry").unwrap().unwrap();
        let quarrying = super::super::lookup(&db, "quarrying").unwrap().unwrap();
        assert_eq!(quarrying, quarry);

        let tar = super::super::lookup(&db, "tar").unwrap().unwrap();
        let tarring = super::super::lookup(&db, "tarring").unwrap().unwrap();
        assert_eq!(tarring, tar);
    }
}
