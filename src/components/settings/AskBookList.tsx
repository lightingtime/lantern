import { useState } from "react";
import { useTranslation } from "react-i18next";
import Button from "../ui/Button";
import Row, { SettingsGroup } from "./SettingsRow";
import { ASK_BOOKS_SHOWN, chapterInHand, type AskBook } from "./ask-book";

/** The books opened so far, each saying only whether it can be asked about as a whole. */
export default function AskBookList({ books }: { books: AskBook[] }) {
  const { t } = useTranslation();
  const [all, setAll] = useState(false);
  if (books.length === 0) return null;
  const shown = all ? books : books.slice(0, ASK_BOOKS_SHOWN);

  const detail = (book: AskBook) => {
    if (book.state !== "preparing") return t(`settings.askBook.detail.${book.state}`);
    const chapter = chapterInHand(book);
    return chapter === null
      ? t("settings.askBook.detail.starting")
      : t("settings.askBook.detail.preparing", { chapter, total: book.chaptersTotal });
  };

  return (
    <SettingsGroup className="mt-4">
      {shown.map((book) => (
        <Row
          key={book.bookId}
          title={<span className="line-clamp-2">{book.title}</span>}
          hint={detail(book)}
          control={(
            <span className="shrink-0 text-callout text-text-secondary" data-ask-book-state={book.state}>
              {t(`settings.askBook.state.${book.state}`)}
            </span>
          )}
        />
      ))}
      {books.length > shown.length && (
        <Button variant="ghost" size="sm" className="mt-1" onClick={() => setAll(true)}>
          {t("settings.askBook.showAll", { count: books.length })}
        </Button>
      )}
    </SettingsGroup>
  );
}
