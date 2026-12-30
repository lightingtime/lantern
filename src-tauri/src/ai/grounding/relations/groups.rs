//! Which names of one passage are one person's.
//!
//! Each passage was asked that (`passage_names`). One answer can be wrong, so
//! the book's other answers about the same names are heard first. All goes in
//! the order of the names' text, never in the order things were stored.

use std::collections::{BTreeMap, BTreeSet, HashMap};

use super::checks::SAME_PERSON;
use super::store::{PassageName, Relation};
use crate::ai::grounding::aliases::foldable_name_text;
use crate::ai::grounding::segment::is_cjk;

/// These only guard against a false answer: Mr. and Mrs. are never one. One
/// that is missing here joins nobody.
const HIS: &str = "\
mr sir lord prince count baron uncle monsieur master brother father grandfather duke king";
const HERS: &str = "\
mrs miss ms lady madame mademoiselle princess countess baroness aunt sister mother grandmother \
duchess queen";

/// A name by its number in `Groups::names`, which are in the order of their text.
pub(super) type Name = usize;

/// How much a name says of who it is, least first.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(super) enum Sort {
    /// Passed on: "Mr. Dashwood" is the father and then the son.
    Shared,
    Given,
    Full,
}

/// A name as it is compared.
pub(super) struct Known {
    pub(super) text: String,
    pub(super) words: BTreeSet<String>,
    pub(super) is_cjk: bool,
    /// Every way the book writes it.
    pub(super) spellings: BTreeSet<String>,
    pub(super) sort: Sort,
    /// How many passages said what sort it is.
    pub(super) votes: usize,
    /// More than half of them said that it is passed on. `Shared` alone can also
    /// mean that nobody knows.
    pub(super) is_passed_on: bool,
}

impl Known {
    fn new((text, spellings): (String, BTreeSet<String>)) -> Self {
        Self {
            words: text.split(' ').map(str::to_string).collect(),
            is_cjk: text.contains(is_cjk),
            text,
            spellings,
            sort: Sort::Shared,
            votes: 0,
            is_passed_on: false,
        }
    }

    /// Whether this is the other name with something more.
    pub(super) fn holds(&self, other: &Known) -> bool {
        match self.is_cjk || other.is_cjk {
            true => self.text.ends_with(&other.text),
            false => self.words.is_superset(&other.words),
        }
    }

    /// Whether one is the other with something left out.
    pub(super) fn is_form_of(&self, other: &Known) -> bool {
        let is_long = |name: &Known| !name.is_cjk || name.text.chars().nth(1).is_some();
        (self.holds(other) || other.holds(self)) && is_long(self) && is_long(other)
    }

    /// Whether its title is a woman's.
    pub(super) fn is_hers(&self) -> bool {
        let title = self.text.split(' ').next();
        title.is_some_and(|title| HERS.split(' ').any(|one| one == title))
    }

    /// Whether the titles say that these are a man and a woman, or mother and
    /// daughter: "Mrs. Bennet" and "Miss Bennet".
    pub(super) fn is_never(&self, other: &Known) -> bool {
        let two = |a: &str, b: &str| {
            let [(a, one), (b, other)] =
                [a, b].map(|name| name.split_once(' ').unwrap_or((name, "")));
            let is = |title: &str, titles: &str| titles.split(' ').any(|one| one == title);
            (is(a, HIS) && is(b, HERS)) || (a == "mrs" && b == "miss" && one == other)
        };
        two(&self.text, &other.text) || two(&other.text, &self.text)
    }

    /// Mr. and Meyer Wolfshiem: a name passed on, and one that ends like it.
    fn shares_family_with(&self, other: &Known) -> bool {
        let one = self.sort.min(other.sort) == Sort::Shared && !other.is_cjk;
        one && self.text.rsplit(' ').next() == other.text.rsplit(' ').next()
    }
}

/// The names one passage uses for one person.
pub(super) struct Group {
    /// The last chunk of the passage.
    pub(super) page: i64,
    pub(super) names: BTreeSet<Name>,
    /// The chunk each name has been in print from without a long silence.
    pub(super) since: HashMap<Name, i64>,
}

#[derive(Default)]
struct Answer {
    several: bool,
    others: BTreeSet<Name>,
}

/// One passage, by the names its rows print.
#[derive(Default)]
struct Page {
    names: BTreeSet<Name>,
    ties: BTreeSet<(Name, Name)>,
    said: BTreeMap<Name, Answer>,
    since: HashMap<Name, i64>,
}

impl Page {
    /// What it says of a name, if it settles whose that is.
    fn clear(&self, name: Name) -> Option<&BTreeSet<Name>> {
        let answer = self.said.get(&name).filter(|answer| !answer.several);
        answer.map(|answer| &answer.others)
    }
}

/// How many passages say that two names are one person's, in halves (one for
/// each side that says so), and how many tell them apart.
#[derive(Default, Clone, Copy)]
struct Votes {
    one: usize,
    two: usize,
}

impl Votes {
    fn say_one(self) -> bool {
        self.one > self.two * 2
    }
}

pub(super) struct Groups {
    pub(super) names: Vec<Known>,
    /// In reading order.
    pub(super) groups: Vec<Group>,
    /// The group of a name in the passage with this last chunk.
    pub(super) at: HashMap<(i64, Name), usize>,
    /// Two groups of one passage that a row ties to each other.
    pub(super) ties: BTreeSet<(usize, usize)>,
    /// Names a passage uses for two people, or doesn't settle.
    pub(super) several: BTreeSet<(i64, Name)>,
    /// Groups with only names that are passed on, whose passage says who it is
    /// there, and was outvoted by the book.
    pub(super) overruled: BTreeSet<usize>,
    /// Names that the book, asked about both, tells apart.
    pub(super) apart: BTreeSet<(Name, Name)>,
    spans: Vec<(i64, i64)>,
}

pub(super) fn pair<T: Ord + Copy>(a: T, b: T) -> (T, T) {
    (a.min(b), a.max(b))
}

/// A name without its stops, capitals and typeset apostrophes.
pub(super) fn folded(printed: &str) -> String {
    let text = foldable_name_text(printed);
    let kept = |c: &&char| c.is_alphanumeric() || matches!(c, ' ' | '\'');
    let bare: String = text.iter().filter(kept).collect();
    let bare = bare.split_whitespace().collect::<Vec<_>>().join(" ");
    match bare.is_empty() {
        true => text.into_iter().collect(),
        false => bare,
    }
}

impl Groups {
    /// Pass what was read up to one position. `spans` are the passages, first
    /// and last chunk; `said` comes with the last chunk of its passage.
    pub(super) fn new(
        rows: &[Relation],
        mut spans: Vec<(i64, i64)>,
        said: &[(i64, PassageName)],
    ) -> Self {
        spans.sort_unstable();
        let printed = rows.iter().flat_map(names_of);
        let printed = printed.chain(
            said.iter()
                .flat_map(|(_, row)| [&row.name, &row.other_name]),
        );
        let mut texts: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
        for name in printed.filter(|name| !name.is_empty()) {
            let spellings = texts.entry(folded(name)).or_default();
            spellings.insert(name.clone());
        }
        let mut groups = Self {
            names: texts.into_iter().map(Known::new).collect(),
            groups: Vec::new(),
            at: HashMap::new(),
            ties: BTreeSet::new(),
            several: BTreeSet::new(),
            overruled: BTreeSet::new(),
            apart: BTreeSet::new(),
            spans,
        };
        let pages = groups.pages(rows, said);
        let votes = count(&pages);
        let told = votes.iter();
        let told = told.filter(|(_, votes)| votes.two > 0 && !votes.say_one());
        groups.apart = told.map(|(names, _)| *names).collect();
        let in_rows: BTreeSet<Name> = pages
            .values()
            .flat_map(|page| &page.names)
            .copied()
            .collect();
        for (last, page) in pages {
            groups.add(last, &page, &votes, &in_rows);
        }
        groups
    }

    /// A name by the way it is written.
    pub(super) fn find(&self, printed: &str) -> Option<Name> {
        let text = folded(printed);
        let at = self.names.binary_search_by(|name| name.text.cmp(&text));
        at.ok()
    }

    /// The last chunk of the passage a chunk is in, or the chunk itself.
    pub(super) fn page_of(&self, chunk: i64) -> i64 {
        let after = self.spans.partition_point(|(first, _)| *first <= chunk);
        let last = after.checked_sub(1).map(|at| self.spans[at].1);
        last.filter(|last| *last >= chunk).unwrap_or(chunk)
    }

    /// Every passage with rows, by its last chunk; and what sort each name is,
    /// by more than half of the passages that say.
    fn pages(&mut self, rows: &[Relation], said: &[(i64, PassageName)]) -> BTreeMap<i64, Page> {
        let mut pages: BTreeMap<i64, Page> = BTreeMap::new();
        for row in rows {
            let page = pages.entry(self.page_of(row.chunk_index)).or_default();
            page.names
                .extend(names_of(row).filter_map(|name| self.find(name)));
            if let (Some(a), Some(b)) = (self.find(&row.a_printed), self.find(&row.b_printed)) {
                // "Lady Lucas" and "lady Lucas" are one name, and no tie.
                if row.kind != SAME_PERSON && a != b {
                    page.ties.insert(pair(a, b));
                }
            }
        }
        let mut sorts: BTreeMap<Name, Vec<Sort>> = BTreeMap::new();
        for (last, row) in said {
            let (Some(page), Some(name)) = (pages.get_mut(last), self.find(&row.name)) else {
                continue;
            };
            let answer = page.said.entry(name).or_default();
            let about = self.find(&row.other_name).unwrap_or(name);
            // The earliest of its spellings.
            let since = page.since.entry(about).or_insert(row.since_chunk);
            *since = row.since_chunk.min(*since);
            let Some(other) = self.find(&row.other_name) else {
                answer.several |= row.several;
                let sort = match row.sort.as_str() {
                    "full" => Sort::Full,
                    "given" => Sort::Given,
                    "shared" => Sort::Shared,
                    _ => continue,
                };
                sorts.entry(name).or_default().push(sort);
                continue;
            };
            answer.others.extend((other != name).then_some(other));
        }
        for (name, said) in sorts {
            let name = &mut self.names[name];
            name.votes = said.len();
            let passed_on = said.iter().filter(|one| **one == Sort::Shared).count();
            name.is_passed_on = passed_on * 2 > said.len();
            for sort in [Sort::Given, Sort::Full] {
                if said.iter().filter(|one| **one >= sort).count() * 2 > said.len() {
                    name.sort = sort;
                }
            }
        }
        pages
    }

    /// Put the names of a passage together, person by person.
    fn add(
        &mut self,
        last: i64,
        page: &Page,
        votes: &BTreeMap<(Name, Name), Votes>,
        in_rows: &BTreeSet<Name>,
    ) {
        let names = &self.names;
        let own = |name: Name| names[name].sort > Sort::Shared;
        // Whether the book bears out what this passage says.
        let agreed = |a: Name, b: Name| {
            let votes = votes.get(&pair(a, b)).copied().unwrap_or_default();
            names[a].is_form_of(&names[b]) || votes.say_one()
        };
        let mut people: Vec<BTreeSet<Name>> =
            page.names.iter().map(|name| [*name].into()).collect();
        let of = |people: &[BTreeSet<Name>], name: Name| {
            people.iter().position(|person| person.contains(&name))
        };
        let mut claims: BTreeMap<Name, BTreeSet<Name>> = BTreeMap::new();
        for name in &page.names {
            for other in page.clear(*name).into_iter().flatten() {
                if !page.names.contains(other) {
                    claims.entry(*other).or_default().insert(*name);
                    continue;
                }
                // Asked about both, both must say so.
                let answered = page.said.contains_key(other);
                let back = page.clear(*other).is_some_and(|back| back.contains(name));
                let (Some(a), Some(b)) = (of(&people, *name), of(&people, *other)) else {
                    continue;
                };
                let mut pairs = people[a]
                    .iter()
                    .flat_map(|x| people[b].iter().map(move |y| (x, y)));
                let two = pairs.any(|(x, y)| {
                    page.ties.contains(&pair(*x, *y)) || names[*x].is_never(&names[*y])
                });
                if a != b && (back || !answered) && !two && agreed(*name, *other) {
                    let (into, from) = pair(a, b);
                    let from = people.remove(from);
                    people[into].extend(from);
                }
            }
        }
        for (other, by) in claims {
            // A name two of them are said to have tells nothing.
            let owners: BTreeSet<_> = by.iter().filter_map(|name| of(&people, *name)).collect();
            let teller = by.iter().rev().max_by_key(|name| names[**name].sort);
            let (1, Some(at), Some(teller)) = (owners.len(), owners.first(), teller) else {
                continue;
            };
            let (told, teller) = (&names[other], *teller);
            // Nobody asked about it here. Where the book was asked elsewhere, a
            // second passage must say so too, or the family name.
            let one = votes.get(&pair(teller, other)).map_or(0, |votes| votes.one);
            let borne_out = told.is_form_of(&names[teller])
                || !in_rows.contains(&other)
                || one > 2
                || told.shares_family_with(&names[teller]);
            // To a name of one's own, every other such name there must agree.
            let denied = |name: &Name| {
                let silent = !by.contains(name) && page.clear(*name).is_some();
                own(other) && own(*name) && silent && !told.is_form_of(&names[*name])
            };
            let mut person = people[*at].iter();
            if agreed(teller, other)
                && borne_out
                && !person.any(|name| denied(name) || told.is_never(&names[*name]))
            {
                people[*at].insert(other);
            }
        }
        people.sort();
        for person in people {
            let at = self.groups.len();
            self.at
                .extend(person.iter().map(|name| ((last, *name), at)));
            let since = |name: &Name| (*name, page.since.get(name).copied().unwrap_or(last));
            self.groups.push(Group {
                page: last,
                since: person.iter().map(since).collect(),
                names: person,
            });
        }
        for (a, b) in &page.ties {
            let (a, b) = (self.at[&(last, *a)], self.at[&(last, *b)]);
            if a != b {
                self.ties.insert(pair(a, b));
            }
        }
        let several = page.said.iter().filter(|(_, answer)| answer.several);
        self.several.extend(several.map(|(name, _)| (last, *name)));
        for name in &page.names {
            for other in page.clear(*name).into_iter().flatten() {
                let back = page.clear(*other).is_some_and(|back| back.contains(name));
                let is_said = back || !page.said.contains_key(other);
                if is_said && !page.ties.contains(&pair(*name, *other)) {
                    self.overrule(last, *name, *other);
                    self.overrule(last, *other, *name);
                }
            }
        }
    }

    /// Note it if a passed-on name was not put with the telling one after all.
    fn overrule(&mut self, last: i64, name: Name, telling: Name) {
        let of = |name: Name| self.at.get(&(last, name)).copied();
        let sort = |name: Name| self.names[name].sort;
        let Some(at) = of(name).filter(|at| of(telling) != Some(*at)) else {
            return;
        };
        let mut names = self.groups[at].names.iter();
        if sort(telling) > Sort::Shared && names.all(|name| sort(*name) == Sort::Shared) {
            self.overruled.insert(at);
        }
    }
}

fn names_of(row: &Relation) -> impl Iterator<Item = &String> {
    [&row.a_printed, &row.b_printed]
        .into_iter()
        .chain(&row.said_by)
}

/// What the whole book says of each two names.
fn count(pages: &BTreeMap<i64, Page>) -> BTreeMap<(Name, Name), Votes> {
    let mut votes: BTreeMap<(Name, Name), Votes> = BTreeMap::new();
    for page in pages.values() {
        let clear = |name: &Name| page.clear(*name).map(|others| (*name, others));
        let clear: Vec<_> = page.said.keys().filter_map(clear).collect();
        for (at, (name, others)) in clear.iter().enumerate() {
            for other in *others {
                let one = &mut votes.entry(pair(*name, *other)).or_default().one;
                if !page.said.contains_key(other) {
                    *one += 2;
                } else if page.clear(*other).is_some_and(|back| back.contains(name)) {
                    *one += 1;
                }
            }
            for (other, back) in &clear[at + 1..] {
                let two = pair(*name, *other);
                let silent = !others.contains(other) && !back.contains(name);
                if silent || page.ties.contains(&two) {
                    votes.entry(two).or_default().two += 1;
                }
            }
        }
        for (a, b) in &page.ties {
            if !page.said.contains_key(a) || !page.said.contains_key(b) {
                votes.entry((*a, *b)).or_default().two += 1;
            }
        }
    }
    votes
}

#[cfg(test)]
#[path = "groups_tests.rs"]
pub(super) mod tests;
