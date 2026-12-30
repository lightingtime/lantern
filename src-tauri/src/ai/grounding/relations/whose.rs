//! Who is who across the passages read so far.
//!
//! A name is not a person: "Consul Buddenbrook" is the father and then the
//! son, and "Tíkhon" a valet in one chapter and a peasant in another. So a
//! row's name is looked up with its passage.
//!
//! Joining two people is worse than showing one twice, and a join is final. So
//! first comes who can NOT be one, and only then who is:
//!
//! 1. List the groups that are never one person: tied to each other, a man and
//!    a woman, or full names that don't go together.
//! 2. Sort by sort, full names first: a name is contested if two who have it
//!    are never one, or go by different names of a higher sort. All contested
//!    names of a sort are known before any name of it joins anybody.
//! 3. The other names join everybody who has them. If names one after another
//!    would still put two who are never one together, none of them joins.
//!
//! So nobody ever holds two groups of the list, whatever the order.
//!
//! Then come links between names from outside the passages. They join what the
//! passages left open, and never two who are tied to each other. Then comes who
//! shares three people with himself (`join_by_ties`), and last, partway through
//! the book, two alike whom the passages after it make one (`join_as_later`).

use std::collections::{BTreeMap, BTreeSet};

use super::checks::{DIRECTED, SAME_PERSON};
use super::groups::{pair, Group, Groups, Name, Sort};
use super::names::alike;
use super::store::{PassageName, Relation};

type Names = BTreeSet<Name>;

/// Two names that are one person's, by more than what the passages say.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct NameLink {
    pub(super) a: String,
    pub(super) b: String,
    /// The reader said so.
    pub(super) taught: bool,
}

struct Somebody {
    /// Numbers of `Groups::groups`, in reading order.
    groups: BTreeSet<usize>,
    names: Names,
}

pub(super) struct Whose {
    book: Groups,
    /// By the first of their groups.
    people: BTreeMap<usize, Somebody>,
    /// The person of each group.
    of: Vec<usize>,
    /// The groups that have a name, and the longer names that hold it.
    groups_with: Vec<Vec<usize>>,
    longer: Vec<Vec<Name>>,
    /// Names that one passage uses for one person.
    together: BTreeSet<(Name, Name)>,
    /// The groups each group is tied to.
    tied: Vec<Vec<usize>>,
    /// The full names of each group, by their number, and which of these sets
    /// are never one person's.
    full: Vec<Option<usize>>,
    never: BTreeSet<(usize, usize)>,
    /// Names that make nobody one.
    contested: Names,
}

impl Whose {
    /// Pass what was read up to one position. `spans` are the passages, first
    /// and last chunk; `said` comes with the last chunk of its passage.
    pub(super) fn new(
        rows: &[Relation],
        spans: Vec<(i64, i64)>,
        said: &[(i64, PassageName)],
        links: &[NameLink],
    ) -> Self {
        let mut whose = Self::joined(rows, spans, said);
        whose.join_in_between();
        // What the reader taught comes first, then what says most.
        let mut links: Vec<_> = links
            .iter()
            .filter_map(|link| {
                let (a, b) = (whose.book.find(&link.a)?, whose.book.find(&link.b)?);
                let least = whose.sort(a).min(whose.sort(b));
                Some((!link.taught, std::cmp::Reverse(least), pair(a, b)))
            })
            .collect();
        links.sort_unstable();
        for (is_guess, _, (a, b)) in links {
            whose.join_linked(a, b, !is_guess);
        }
        whose.join_by_ties(rows);
        whose
    }

    /// Everybody whom a name makes one, wherever in the book they are.
    fn joined(rows: &[Relation], spans: Vec<(i64, i64)>, said: &[(i64, PassageName)]) -> Self {
        let book = Groups::new(rows, spans, said);
        let mut groups_with = vec![Vec::new(); book.names.len()];
        let mut together = BTreeSet::new();
        for (at, group) in book.groups.iter().enumerate() {
            for name in &group.names {
                // Whose name this is there, nobody can say.
                if !book.overruled.contains(&at) {
                    groups_with[*name].push(at);
                }
                together.extend(group.names.range(name + 1..).map(|other| (*name, *other)));
            }
        }
        let mut tied = vec![Vec::new(); book.groups.len()];
        for (a, b) in &book.ties {
            tied[*a].push(*b);
            tied[*b].push(*a);
        }
        let people = book.groups.iter().enumerate().map(|(at, group)| {
            let names = group.names.clone();
            let groups = BTreeSet::from([at]);
            (at, Somebody { groups, names })
        });
        let mut whose = Self {
            people: people.collect(),
            of: (0..book.groups.len()).collect(),
            groups_with,
            longer: Vec::new(),
            together,
            tied,
            full: Vec::new(),
            never: BTreeSet::new(),
            contested: Names::new(),
            book,
        };
        whose.longer = (0..whose.book.names.len())
            .map(|name| whose.longer_than(name))
            .collect();
        whose.list_full_names();
        for sort in [Sort::Full, Sort::Given, Sort::Shared] {
            whose.join_by(sort);
        }
        whose
    }

    fn sort(&self, name: Name) -> Sort {
        self.book.names[name].sort
    }

    /// "George B. Wilson" also has the name "George Wilson".
    fn longer_than(&self, name: Name) -> Vec<Name> {
        let short = &self.book.names[name];
        if short.sort == Sort::Shared || (short.sort == Sort::Given && !short.is_cjk) {
            return Vec::new();
        }
        let is_longer = |other: &Name| {
            let long = &self.book.names[*other];
            let is_other = *other != name && long.sort == Sort::Full;
            is_other && long.holds(short) && !short.holds(long) && !self.is_wife(name, *other)
        };
        (0..self.book.names.len()).filter(is_longer).collect()
    }

    /// "Mrs. Rawdon Crawley" is not Rawdon Crawley, unless a passage says so.
    fn is_wife(&self, a: Name, b: Name) -> bool {
        let text = |name: Name| self.book.names[name].text.strip_prefix("mrs ");
        let is_long = |rest: Option<&str>| rest.is_some_and(|rest| rest.contains(' '));
        let one =
            (is_long(text(a)) && text(b).is_none()) || (is_long(text(b)) && text(a).is_none());
        one && !self.together.contains(&pair(a, b))
    }

    /// Whether two people both go by a name, or by a longer and a shorter form
    /// of it. Not by a contested one: "George Wilson" fits George B. and C.
    ///
    /// Only their most telling names count: "John" says nothing about John B.
    /// and John C. Where each has a full name the other lacks, only those do:
    /// that both are "Mr. George Moor" doesn't make C. and D. one.
    fn agree(&self, one: &Names, other: &Names) -> bool {
        let highest = |names: &Names| names.iter().map(|name| self.sort(*name)).max();
        let least = highest(one).min(highest(other));
        let telling = |names: &Names| -> Names {
            let names = names.iter().copied();
            names
                .filter(|name| Some(self.sort(*name)) >= least)
                .collect()
        };
        let (mut one, mut other) = (telling(one), telling(other));
        let is_full = least == Some(Sort::Full);
        if is_full {
            if !one.is_subset(&other) && !other.is_subset(&one) {
                (one, other) = (&one - &other, &other - &one);
            }
            for names in [&mut one, &mut other] {
                let all = names.clone();
                names.retain(|name| !self.longer[*name].iter().any(|long| all.contains(long)));
            }
        }
        let is_free = |name: Name| !self.contested.contains(&name);
        let goes = |a: Name, b: Name| {
            let (x, y) = (&self.book.names[a], &self.book.names[b]);
            if a == b || (x.is_form_of(y) && !self.is_wife(a, b)) {
                return is_free(if y.holds(x) { a } else { b });
            }
            is_full && is_free(a) && is_free(b) && self.together.contains(&pair(a, b))
        };
        one.iter().any(|a| other.iter().any(|b| goes(*a, *b)))
    }

    /// Before any name is contested: which full names don't go together.
    fn list_full_names(&mut self) {
        let full = |group: &Group| -> Names {
            let names = group.names.iter().copied();
            names
                .filter(|name| self.sort(*name) == Sort::Full)
                .collect()
        };
        let of: Vec<Names> = self.book.groups.iter().map(full).collect();
        let all: BTreeSet<&Names> = of.iter().filter(|names| !names.is_empty()).collect();
        let all: Vec<&Names> = all.into_iter().collect();
        let mut never = BTreeSet::new();
        for (a, one) in all.iter().enumerate() {
            let after = all.iter().enumerate().skip(a + 1);
            never.extend(
                after
                    .filter(|(_, other)| !self.agree(one, other))
                    .map(|(b, _)| (a, b)),
            );
        }
        self.full = of
            .iter()
            .map(|names| all.binary_search(&names).ok())
            .collect();
        self.never = never;
    }

    /// Whether two groups of these people are never one person. Nobody holds
    /// two such groups yet, so it is always two people.
    fn are_never_one(&self, people: &BTreeSet<usize>) -> bool {
        let groups = people.iter().flat_map(|one| &self.people[one].groups);
        let full: BTreeSet<usize> = groups.filter_map(|group| self.full[*group]).collect();
        let mut pairs = full
            .iter()
            .flat_map(|a| full.range(a + 1..).map(move |b| (*a, *b)));
        pairs.any(|pair| self.never.contains(&pair)) || self.are_tied(people)
    }

    /// Whether two of these people are tied to each other, or their titles say
    /// a man and a woman.
    fn are_tied(&self, people: &BTreeSet<usize>) -> bool {
        let mut groups = people.iter().flat_map(|one| &self.people[one].groups);
        let is_tied = |group: &usize| {
            let mut tied = self.tied[*group].iter();
            tied.any(|other| people.contains(&self.of[*other]))
        };
        if groups.any(is_tied) {
            return true;
        }
        let names: Names = people
            .iter()
            .flat_map(|one| &self.people[one].names)
            .copied()
            .collect();
        let known = &self.book.names;
        let mut pairs = names
            .iter()
            .flat_map(|a| names.range(a + 1..).map(move |b| (*a, *b)));
        pairs.any(|(a, b)| known[a].is_never(&known[b]))
    }

    /// The names of a person that say more of who it is than `name` does.
    fn own(&self, person: usize, name: Name) -> Names {
        let short = &self.book.names[name];
        let says_more = |other: &Name| {
            let long = &self.book.names[*other];
            if short.sort == Sort::Full {
                return long.sort == Sort::Full && !short.holds(long);
            }
            // Asked about only once, a sort can be a slip. So one that has
            // nothing in common with the name may be their own.
            let shares = match short.is_cjk || long.is_cjk {
                true => long.text.chars().any(|c| short.text.contains(c)),
                false => !long.words.is_disjoint(&short.words),
            };
            let maybe = short.sort == Sort::Shared && long.votes == 1 && !shares;
            long.sort > short.sort || (*other != name && maybe)
        };
        let names = self.people[&person].names.iter().copied();
        names.filter(says_more).collect()
    }

    /// Whether two of these people, each given by such names, don't agree.
    fn any_differ(&self, own: impl Iterator<Item = Names>) -> bool {
        // Many people, few names: two of a kind stand for all of them.
        let mut kinds: BTreeMap<Names, usize> = BTreeMap::new();
        for names in own.filter(|names| !names.is_empty()) {
            *kinds.entry(names).or_default() += 1;
        }
        let kinds: Vec<_> = kinds.iter().collect();
        kinds.iter().enumerate().any(|(at, (one, count))| {
            let mut after = kinds[at + 1..].iter();
            (**count > 1 && !self.agree(one, one))
                || after.any(|(other, _)| !self.agree(one, other))
        })
    }

    /// Everybody who has a name, and apart from them those who are read by it
    /// alone, long before somebody known by more has it.
    fn holders(&self, name: Name) -> [BTreeSet<usize>; 2] {
        let person = |group: &usize| self.of[*group];
        let is_known = |one: &usize| self.people[one].names.len() > 1;
        let printed = &self.groups_with[name];
        let known = printed.iter().filter(|group| is_known(&person(group)));
        // Whoever has it through a longer name alone doesn't count: how long this
        // one was silent before that, nobody looked.
        let since = known
            .map(|group| self.book.groups[*group].since[&name])
            .min();
        let since = since.filter(|_| self.sort(name) < Sort::Full);
        let mut last: BTreeMap<usize, i64> = BTreeMap::new();
        for group in printed {
            let last = last.entry(person(group)).or_insert(i64::MIN);
            *last = self.book.groups[*group].page.max(*last);
        }
        let is_early = |(one, last): &(&usize, &i64)| !is_known(one) && Some(**last) < since;
        let (early, all): (Vec<_>, Vec<_>) = last.iter().partition(is_early);
        let [mut all, early]: [BTreeSet<usize>; 2] =
            [all, early].map(|people| people.into_iter().map(|(one, _)| *one).collect());
        let longer = self.longer[name].iter();
        all.extend(longer.flat_map(|longer| self.groups_with[*longer].iter().map(person)));
        [all, early]
    }

    fn join_by(&mut self, sort: Sort) {
        let names = (0..self.book.names.len()).filter(|name| self.sort(*name) == sort);
        let holders: Vec<_> = names.map(|name| (name, self.holders(name))).collect();
        let clash = holders
            .iter()
            .filter(|(_, [all, _])| self.are_never_one(all));
        let clash: Names = clash.map(|(name, _)| *name).collect();
        self.contested.extend(clash);
        loop {
            // Contested, a name is no agreement any more: one can bring another.
            let is_new = |(name, [all, _]): &&(Name, [BTreeSet<usize>; 2])| {
                let own = all.iter().map(|one| self.own(*one, *name));
                !self.contested.contains(name) && self.any_differ(own)
            };
            let more: Names = holders
                .iter()
                .filter(is_new)
                .map(|(name, _)| *name)
                .collect();
            if more.is_empty() {
                break;
            }
            self.contested.extend(more);
        }

        // Whom the names would make one, and by which names.
        let mut parts: Vec<(BTreeSet<usize>, Names)> = Vec::new();
        for (name, [all, early]) in holders {
            let all = (!self.contested.contains(&name)).then_some(all);
            for people in all.into_iter().chain([early]).filter(|all| all.len() > 1) {
                let mut part = (people, Names::from([name]));
                parts.retain_mut(|other| {
                    let is_apart = part.0.is_disjoint(&other.0);
                    if !is_apart {
                        part.0.append(&mut other.0);
                        part.1.append(&mut other.1);
                    }
                    is_apart
                });
                parts.push(part);
            }
        }
        // Judged on what was known before any of them joins.
        let differ = |people: &BTreeSet<usize>| {
            let own = people.iter().map(|one| -> Names {
                let names = self.people[one].names.iter().copied();
                names.filter(|name| self.sort(*name) > sort).collect()
            });
            self.any_differ(own)
        };
        let is_wrong = |people: &BTreeSet<usize>| self.are_never_one(people) || differ(people);
        let (wrong, right): (Vec<_>, Vec<_>) =
            parts.into_iter().partition(|(people, _)| is_wrong(people));
        for (people, _) in right {
            self.merge(people);
        }
        self.contested
            .extend(wrong.into_iter().flat_map(|(_, names)| names));
    }

    fn merge(&mut self, people: BTreeSet<usize>) {
        let mut all = people.into_iter();
        let Some(first) = all.next() else { return };
        for one in all {
            let gone = self.people.remove(&one);
            if let (Some(into), Some(gone)) = (self.people.get_mut(&first), gone) {
                for group in &gone.groups {
                    self.of[*group] = first;
                }
                into.groups.extend(gone.groups);
                into.names.extend(gone.names);
            }
        }
    }

    /// Whoever has only a contested name is one person as long as nobody known
    /// by more, and no two people of one passage, have it in between.
    fn join_in_between(&mut self) {
        let mut names: Vec<Name> = self.contested.iter().copied().collect();
        names.sort_by_cached_key(|name| {
            let text = &self.book.names[*name].text;
            let words = text.split(' ').count();
            std::cmp::Reverse((self.sort(*name), words, text.chars().count()))
        });
        for name in names {
            let mut pages: BTreeMap<i64, BTreeSet<usize>> = BTreeMap::new();
            for one in self.longer[name].iter().chain([&name]) {
                for group in &self.groups_with[*one] {
                    let page = self.book.groups[*group].page;
                    pages.entry(page).or_default().insert(*group);
                }
            }
            let is_known = |group: &usize| !self.own(self.of[*group], name).is_empty();
            let pages: Vec<_> = pages
                .into_values()
                .map(|groups| (groups.iter().any(is_known), groups))
                .collect();
            let mut before: Option<usize> = None;
            for (is_known, groups) in pages {
                let here: BTreeSet<usize> = groups.iter().map(|group| self.of[*group]).collect();
                let one = here
                    .first()
                    .copied()
                    .filter(|_| !is_known && here.len() == 1);
                if let (Some(before), Some(one)) = (before, one) {
                    let both = BTreeSet::from([self.of[before], one]);
                    if both.len() > 1
                        && self.fit(self.of[before], one, name)
                        && !self.are_never_one(&both)
                    {
                        self.merge(both);
                    }
                }
                before = one;
            }
        }
    }

    /// Whether two people have a name in common beside this one, or one of
    /// them has no other to differ by.
    fn fit(&self, one: usize, other: usize, name: Name) -> bool {
        let others = |person: usize| -> Names {
            let names = self.people[&person].names.iter().copied();
            names.filter(|other| *other != name).collect()
        };
        let (one, other) = (others(one), others(other));
        let known = &self.book.names;
        let goes = |a: Name, b: Name| known[a].is_form_of(&known[b]) && !self.is_wife(a, b);
        let mut pairs = one.iter().flat_map(|a| other.iter().map(move |b| (*a, *b)));
        one.is_empty() || other.is_empty() || pairs.any(|(a, b)| a == b || goes(a, b))
    }

    /// Join two names from outside the passages, if each is one person's.
    fn join_linked(&mut self, a: Name, b: Name, taught: bool) {
        let (Some(one), Some(other)) = (self.only_one(a), self.only_one(b)) else {
            return;
        };
        let both = BTreeSet::from([one, other]);
        if both.len() < 2 || self.are_tied(&both) {
            return;
        }
        // The reader knows better than what an answer left out.
        if !taught {
            let least = if self.sort(a) <= self.sort(b) { a } else { b };
            // Two full names are nobody else's. Any other can be two people's,
            // who then go by different names that say more.
            let own = both.iter().map(|one| self.own(*one, least));
            let differ = self.sort(least) < Sort::Full && self.any_differ(own);
            let is_open = [a, b].iter().any(|name| self.contested.contains(name));
            if differ || is_open || self.is_told_apart(one, other) {
                return;
            }
        }
        self.merge(both);
    }

    /// "Fitzwilliam Darcy" signs a letter that never says Mr. Darcy, yet both
    /// have the same sister, the same cousin and the same enemy. Three such
    /// people make one man of them if no other man is read with that family name.
    /// One is a brother or sister, whom his wife and his father don't share, and
    /// one is no kin of either, for his brothers' sake.
    fn join_by_ties(&mut self, rows: &[Relation]) {
        const KIN: [&str; 5] = ["spouse", "sibling", "relative", "parent", "grandparent"];
        let mut ties: BTreeMap<usize, BTreeSet<(&str, bool, usize)>> = BTreeMap::new();
        for row in rows.iter().filter(|row| row.kind != SAME_PERSON) {
            // A name its passage leaves open proves nothing.
            let of = |name: &str| self.at(row.chunk_index, name).filter(|(_, open)| !open);
            let (Some((a, _)), Some((b, _))) = (of(&row.a_printed), of(&row.b_printed)) else {
                continue;
            };
            let kind = row.kind.as_str();
            // Whose parent, or whose child: only these read differently.
            let directed = DIRECTED.contains(&kind) || kind == "love";
            ties.entry(a).or_default().insert((kind, directed, b));
            ties.entry(b).or_default().insert((kind, false, a));
        }
        // By family name: who has a full name, who one that is passed on, and
        // who another name, or one of which nobody knows what it is.
        let mut families: BTreeMap<&str, [BTreeSet<usize>; 3]> = BTreeMap::new();
        for (at, person) in &self.people {
            for name in person.names.iter().map(|name| &self.book.names[*name]) {
                if name.is_cjk || name.is_hers() {
                    continue;
                }
                let (is_bare, family) = match name.text.rsplit_once(' ') {
                    Some((_, family)) => (false, family),
                    None => (true, &*name.text),
                };
                let which = match name.sort {
                    Sort::Full if !is_bare => 0,
                    Sort::Shared if !is_bare && name.is_passed_on => 1,
                    _ => 2,
                };
                families.entry(family).or_default()[which].insert(*at);
            }
        }
        let mut found = Vec::new();
        for [full, passed_on, others] in families.values() {
            let both = full | passed_on;
            let is_open = both.len() != 2 || !others.is_subset(&both);
            if full.len() != 1 || passed_on.len() != 1 || is_open {
                continue;
            }
            let [Some(one), Some(other)] = [both.first(), both.last()] else {
                continue;
            };
            let (Some(his), Some(theirs)) = (ties.get(one), ties.get(other)) else {
                continue;
            };
            let same: Vec<_> = his.intersection(theirs).collect();
            let shared: BTreeSet<_> = same.iter().map(|(.., who)| who).collect();
            let kin: BTreeSet<_> = his
                .union(theirs)
                .filter(|(kind, ..)| KIN.contains(kind))
                .map(|(.., who)| who)
                .collect();
            let has_sibling = same.iter().any(|(kind, ..)| *kind == "sibling");
            if shared.len() > 2 && has_sibling && !shared.is_subset(&kin) {
                found.push((*one, *other));
            }
        }
        for (one, other) in found {
            // One of them can have been joined by another family name.
            let (one, other) = (self.of[one], self.of[other]);
            if !self.are_told_apart(one, other) {
                self.merge(BTreeSet::from([one, other]));
            }
        }
    }

    /// The person of `later`, who has all that is on file, for each person here:
    /// only for those who are one person there too, wherever they are named.
    pub(super) fn found_in(&self, later: &Whose) -> BTreeMap<usize, usize> {
        let mut found: BTreeMap<usize, BTreeSet<Option<usize>>> = BTreeMap::new();
        for ((page, name), group) in &self.book.at {
            let there = later.book.find(&self.book.names[*name].text);
            let there = there.and_then(|name| later.book.at.get(&(*page, name)));
            let there = there.map(|group| later.of[*group]);
            found.entry(self.of[*group]).or_default().insert(there);
        }
        let one = |who: BTreeSet<Option<usize>>| match who.len() {
            1 => who.into_iter().next().flatten(),
            _ => None,
        };
        let found = found.into_iter();
        found
            .filter_map(|(person, who)| Some((person, one(who)?)))
            .collect()
    }

    /// Partway through the book little is known yet, and one person can be read
    /// as two. `later` has all that is on file. It makes nobody one here whom
    /// the reader wouldn't take for one: only two whose names look alike, and
    /// not if anything read so far speaks against it.
    pub(super) fn join_as_later(&mut self, later: &Whose) {
        let mut names: BTreeMap<usize, Names> = BTreeMap::new();
        for ((_, name), group) in &self.book.at {
            names.entry(self.of[*group]).or_default().insert(*name);
        }
        let mut same: BTreeMap<usize, Vec<(usize, Names)>> = BTreeMap::new();
        for (person, who) in self.found_in(later) {
            let names = names.remove(&person).unwrap_or_default();
            same.entry(who).or_default().push((person, names));
        }
        for people in same.into_values() {
            for (at, (one, names)) in people.iter().enumerate() {
                for (other, theirs) in &people[at + 1..] {
                    let (one, other) = (self.of[*one], self.of[*other]);
                    let printed = |name: &Name| self.book.names[*name].spellings.iter();
                    let mut theirs = theirs.iter().flat_map(printed);
                    let is_alike = theirs.any(|b| {
                        let mut names = names.iter().flat_map(printed);
                        names.any(|a| a == b || alike(a, b))
                    });
                    if one != other && is_alike && !self.are_told_apart(one, other) {
                        self.merge(BTreeSet::from([one, other]));
                    }
                }
            }
        }
    }

    /// Whether anything at all speaks against these people being one.
    fn are_told_apart(&self, one: usize, other: usize) -> bool {
        let own = |one: usize| -> Names {
            let names = self.people[&one].names.iter().copied();
            names
                .filter(|name| self.sort(*name) > Sort::Shared)
                .collect()
        };
        self.is_told_apart(one, other)
            || self.are_never_one(&BTreeSet::from([one, other]))
            || self.any_differ([one, other].map(own).into_iter())
    }

    /// Whether the book tells a name of one apart from a name of the other.
    fn is_told_apart(&self, one: usize, other: usize) -> bool {
        let [one, other] = [one, other].map(|one| &self.people[&one].names);
        let mut apart = self.book.apart.iter();
        apart.any(|(a, b)| {
            (one.contains(a) && other.contains(b)) || (one.contains(b) && other.contains(a))
        })
    }

    fn only_one(&self, name: Name) -> Option<usize> {
        let has = |group: &&usize| self.book.groups[**group].names.contains(&name);
        let overruled = self.book.overruled.iter().filter(has);
        let groups = self.groups_with[name].iter().chain(overruled);
        let mut people = groups.map(|group| self.of[*group]);
        let one = people.next()?;
        people.all(|other| other == one).then_some(one)
    }

    /// The person a name means wherever it stands, if it is one person's.
    pub(super) fn only(&self, printed: &str) -> Option<usize> {
        self.only_one(self.book.find(printed)?)
    }

    /// Every name of a person, each as the book writes it.
    pub(super) fn names_of(&self, person: usize) -> impl Iterator<Item = &String> {
        let names = self.people[&person].names.iter();
        names.flat_map(|name| &self.book.names[*name].spellings)
    }

    /// What sort of name it is, if a passage said so.
    pub(super) fn sort_of(&self, printed: &str) -> Option<Sort> {
        let name = &self.book.names[self.book.find(printed)?];
        (name.votes > 0).then_some(name.sort)
    }

    /// Who a name is in the passage of a chunk, by a number that is the same
    /// for the same person, and whether the passage left open whose it is.
    pub(super) fn at(&self, chunk: i64, printed: &str) -> Option<(usize, bool)> {
        let at = (self.book.page_of(chunk), self.book.find(printed)?);
        let person = self.of[*self.book.at.get(&at)?];
        Some((person, self.book.several.contains(&at)))
    }
}

#[cfg(test)]
#[path = "whose_tests.rs"]
mod tests;
