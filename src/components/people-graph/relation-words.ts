import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { wordOnLine } from "./saved-relations";
import { wordSeenFrom, type GraphRelation } from "./ego-layout";

/** How a relation is put into words everywhere in the graph: the word itself, and where it comes from. */
export function useRelationWords() {
  const { t } = useTranslation();
  const words = useCallback((relation: GraphRelation, seenFrom: string) => {
    const word = wordSeenFrom(relation, seenFrom);
    if (relation.kind === "said") return t("peopleGraph.said", { word });
    if (relation.kind === "inferred") return t("peopleGraph.inferred", { word });
    return word;
  }, [t]);
  const onLine = useCallback((relation: GraphRelation) => wordOnLine(t, relation), [t]);
  const source = (relation: GraphRelation) =>
    [relation.speaker && t("peopleGraph.saidBy", { name: relation.speaker }), relation.sectionTitle].filter(Boolean).join(" · ");
  return { words, onLine, source };
}
