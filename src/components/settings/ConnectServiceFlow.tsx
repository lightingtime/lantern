import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { ChevronRight, Search } from "../icons.ts";
import Button from "../ui/Button";
import Input from "../ui/Input";
import Spinner from "../ui/Spinner";
import { SettingsSubPageHeader } from "./SettingsRow";
import type { NewServiceKind, NewServiceTarget } from "./ai-add-target";
import ModelPickList from "./ModelPickList";
import { KeyField, ListStatus, ServiceKeyFields } from "./ServiceKeyFields";
import { useModelListing } from "./useModelListing";
import { defaultServiceName } from "./ai-names";
import { modelDisplayName } from "./ai-prices";
import { availablePresets, isLocalModelServerProvider } from "./aiPresets";
import { platform } from "../../services/platform";
import { cleanApiKey, cleanText } from "../../utils/cleanInput";

/** 接入服务's list, in this order: the everyday ones, the local ones, then anything else (maple 12-07). */
const CONNECT_ORDER: NewServiceKind[] = ["deepseek", "openai", "anthropic", "gemini", "ollama", "lmstudio", "custom"];

export type ConnectStep = "kind" | "key" | "models";

interface ConnectServiceFlowProps {
  /** Where the flow returns to (the services list), named on its back link. */
  backLabel: string;
  onCancel: () => void;
  /** Start past step 1, on this kind (添加 Luna: 自定义). */
  initialKind?: NewServiceKind;
  /** Words already in step 3's search box. */
  initialQuery?: string;
  /** The flow's own step, so Escape and the edge swipe can go back one. */
  step: ConnectStep;
  onStep: (step: ConnectStep) => void;
  listModels: (target: NewServiceTarget) => Promise<string[]>;
  onAdd: (target: NewServiceTarget, modelIds: string[]) => Promise<void>;
}

/**
 * 接入服务 (12-07, P2): the usual way — pick the kind of service, give it a
 * key (and an address, for 自定义; a local one needs neither), tick its
 * models. One step a page, pushed in place like a service's page. The key is
 * checked as soon as it is pasted, by asking for the model list; the models
 * are checked one by one once added (P0-b).
 */
export default function ConnectServiceFlow({
  backLabel,
  onCancel,
  initialKind,
  initialQuery = "",
  step,
  onStep,
  listModels,
  onAdd,
}: ConnectServiceFlowProps) {
  const { t } = useTranslation();
  const kinds = useMemo(() => {
    const presets = availablePresets(platform.hasLocalModelRuntime);
    return CONNECT_ORDER.filter((kind) => presets.some((preset) => preset.provider === kind));
  }, []);
  const [kind, setKind] = useState<NewServiceKind | null>(initialKind ?? null);
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [name, setName] = useState("");
  const [picked, setPicked] = useState<Set<string>>(() => new Set());
  const [query, setQuery] = useState(initialQuery);
  const [manualOpen, setManualOpen] = useState(false);
  const [manual, setManual] = useState("");
  const [adding, setAdding] = useState(false);

  const keyless = kind ? isLocalModelServerProvider(kind) : false;
  const target: NewServiceTarget | null = kind
    ? { kind: "new", service: kind, baseUrl: cleanText(baseUrl), apiKey: cleanApiKey(apiKey), name: cleanText(name) }
    : null;
  const ready = kind != null
    && (kind !== "custom" || cleanText(baseUrl) !== "")
    && (keyless || cleanApiKey(apiKey) !== "");
  const listing = useModelListing(ready, `${kind}|${cleanText(baseUrl)}|${cleanApiKey(apiKey)}|${cleanText(name)}`, () => (
    target ? listModels(target) : Promise.reject(new Error("no service"))
  ));
  const kindName = kind ? t(`settings.models.newService.${kind}`) : "";
  const namePlaceholder = kind ? defaultServiceName(kind, cleanText(baseUrl) || null, t) : "";
  const serviceTitle = cleanText(name) || namePlaceholder;
  const unlisted = listing.error?.error_kind === "list_unavailable";
  const canGoOn = listing.models != null || unlisted;

  const choose = (next: NewServiceKind) => {
    if (next !== kind) {
      listing.reset();
      setKind(next);
      setBaseUrl("");
      setApiKey("");
      setName("");
      setPicked(new Set());
      setManualOpen(false);
    }
    onStep(isLocalModelServerProvider(next) ? "models" : "key");
  };
  const toggle = (id: string) => setPicked((current) => {
    const next = new Set(current);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  });
  const addManual = () => {
    const id = manual.trim();
    if (!id) return;
    listing.setModels((current) => (current?.includes(id) ? current : [id, ...(current ?? [])]));
    setPicked((current) => new Set(current).add(id));
    setManual("");
  };
  const shown = (listing.models ?? []).filter((id) => {
    const needle = query.trim().toLowerCase();
    return !needle || id.toLowerCase().includes(needle) || modelDisplayName(id).toLowerCase().includes(needle);
  });
  const stepLine = (n: number) => t("settings.connect.step", { n, total: keyless ? 2 : 3 });

  if (step === "kind" || !kind) {
    return (
      <div className="pb-6 pt-2" data-ai-page="connect" data-connect-step="kind">
        <SettingsSubPageHeader backLabel={backLabel} title={t("settings.models.addService")} onBack={onCancel} />
        <p className="-mt-1 mb-3 text-caption text-text-muted">{stepLine(1)} · {t("settings.connect.pickKind")}</p>
        <div className="settings-block divide-y divide-border-light">
          {kinds.map((option) => (
            <button
              key={option}
              type="button"
              data-connect-kind={option}
              onClick={() => choose(option)}
              className="flex min-h-[56px] w-full items-center gap-3 px-4 py-2 text-left hover:bg-bg-input touch:min-h-[64px]"
            >
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate text-body font-semibold text-text-primary touch:text-callout">{t(`settings.models.newService.${option}`)}</span>
                <span className="truncate text-caption text-text-muted">{t(`settings.models.newServiceDescription.${option}`)}</span>
              </span>
              <ChevronRight size={16} className="shrink-0 text-text-muted" />
            </button>
          ))}
        </div>
      </div>
    );
  }

  if (step === "key" && !keyless) {
    return (
      <div className="pb-6 pt-2" data-ai-page="connect" data-connect-step="key">
        <SettingsSubPageHeader backLabel={t("settings.models.addService")} title={kindName} onBack={() => onStep("kind")} />
        <p className="-mt-1 mb-3 text-caption text-text-muted">{stepLine(2)} · {t("settings.connect.giveKey")}</p>
        <div className="settings-block flex flex-col gap-4 px-4 py-4">
          <ServiceKeyFields
            provider={kind}
            baseUrl={baseUrl}
            onBaseUrl={setBaseUrl}
            apiKey={apiKey}
            onApiKey={setApiKey}
            serviceName={kindName}
          />
          <ListStatus
            listing={listing.listing}
            models={listing.models}
            error={listing.error}
            provider={kind}
            baseUrl={cleanText(baseUrl) || null}
            name={serviceTitle}
            onRetry={listing.retry}
          />
          <KeyField label={t("settings.models.name")} hint={t("settings.models.nameHint")}>
            <Input value={name} maxLength={100} onChange={(event) => setName(event.target.value)} placeholder={namePlaceholder} />
          </KeyField>
        </div>
        <div className="mt-4 flex justify-end">
          <Button
            variant="primary"
            disabled={!canGoOn}
            onClick={() => {
              if (unlisted) setManualOpen(true);
              onStep("models");
            }}
          >
            {t("settings.connect.next")}
          </Button>
        </div>
      </div>
    );
  }

  const count = picked.size;
  return (
    <div className="pb-6 pt-2" data-ai-page="connect" data-connect-step="models">
      <SettingsSubPageHeader
        backLabel={keyless ? t("settings.models.addService") : kindName}
        title={t("settings.connect.pickModels", { name: serviceTitle })}
        onBack={() => onStep(keyless ? "kind" : "key")}
      />
      <p className="-mt-1 mb-3 text-caption text-text-muted">
        {stepLine(keyless ? 2 : 3)} · {listing.models ? t("settings.models.pickHint") : t("settings.connect.pickKindModels")}
      </p>
      {keyless && (
        <div className="mb-3">
          <ListStatus
            listing={listing.listing}
            models={null}
            error={listing.error}
            provider={kind}
            baseUrl={null}
            name={serviceTitle}
            onRetry={listing.retry}
          />
        </div>
      )}
      {listing.models && (listing.models.length > 8 || query) && (
        <Input
          className="mb-3"
          icon={<Search size={14} />}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder={t("settings.models.search")}
        />
      )}
      {listing.models && (
        <div className="settings-block px-2 py-2">
          <ModelPickList models={shown} picked={picked} onToggle={toggle} />
        </div>
      )}
      {manualOpen || unlisted ? (
        <div className="mt-3 flex items-center gap-2">
          <Input
            className="min-w-0 flex-1"
            value={manual}
            onChange={(event) => setManual(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") addManual();
            }}
            placeholder={t("settings.models.manualPlaceholder")}
          />
          <Button variant="secondary" size="sm" disabled={!manual.trim()} onClick={addManual}>
            {t("settings.models.manualAdd")}
          </Button>
        </div>
      ) : listing.models ? (
        <button
          type="button"
          onClick={() => setManualOpen(true)}
          className="mt-2 text-caption text-text-secondary hover:text-text-primary"
        >
          {t("settings.models.manual")}
        </button>
      ) : null}
      <div className="mt-4 flex justify-end">
        <Button
          variant="primary"
          disabled={count === 0 || !target || adding}
          onClick={() => {
            if (!target) return;
            setAdding(true);
            void onAdd(target, [...picked]).finally(() => setAdding(false));
          }}
        >
          {adding && <Spinner size="md" />}
          {count > 0 ? t("settings.models.addCount", { count }) : t("settings.models.addNone")}
        </Button>
      </div>
    </div>
  );
}
