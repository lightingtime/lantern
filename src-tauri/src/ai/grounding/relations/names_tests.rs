use super::*;

#[test]
fn names_are_alike_by_their_form_and_never_by_the_family_name() {
    for (a, b) in [
        ("Mr. Darcy", "Darcy"),
        ("Elizabeth", "Elizabeth Bennet"),
        ("Lizzy", "Elizabeth"),
        ("Eliza", "Elizabeth"),
        ("黛玉", "林黛玉"),
        ("三藏", "唐三藏"),
        ("伊丽莎白", "伊丽莎白·班纳特"),
    ] {
        assert!(alike(a, b) && alike(b, a), "{a} / {b}");
    }
    for (a, b) in [
        ("Jane Bennet", "Elizabeth Bennet"),
        ("Bennet", "Elizabeth Bennet"),
        ("Mr. Bennet", "Mrs. Bennet"),
        ("Miss Darcy", "Mr. Darcy"),
        ("Old Wickham", "Wickham"),
        ("Jane", "Elizabeth"),
        ("Ann", "Anthony"),
        ("Mr.", "Mr. Darcy"),
        ("王夫人", "王熙鳳"),
        ("玉", "黛玉"),
        ("班纳特", "伊丽莎白·班纳特"),
        ("班纳特", "伊丽莎白．班纳特"),
        ("吉英·班纳特", "伊丽莎白·班纳特"),
        ("老葛朗台", "葛朗台"),
    ] {
        assert!(!alike(a, b) && !alike(b, a), "{a} / {b}");
    }
}
