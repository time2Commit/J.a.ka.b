"use client";

import {
  API_TOKEN_MAX_DAYS,
  API_TOKEN_SCOPES,
  type ApiTokenCreateInput,
  type ApiTokenScope,
} from "@jakab/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Copy, Trash2 } from "lucide-react";
import { useLocale, useTranslations } from "next-intl";
import { useRef, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { api } from "@/lib/api";
import { copyFromField } from "./copy-text";
import { SectionCard } from "./section-card";

interface Token {
  id: string;
  name: string;
  prefix: string;
  scopes: ApiTokenScope[];
  expiresAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
}
interface AiAccess {
  enabled: boolean;
  /** Where the clients connect. */
  endpoint: string;
  tokens: Token[];
}

const KEY = ["ai-access"];

/** A settings change of this section: refreshes it, and says so when it did not work. */
function useAiAccessMutation<T, R = unknown>(
  fn: (input: T) => Promise<R>,
  successMessage?: string,
  /** How long the result stays in the query client after nothing shows it any more. */
  gcTime?: number,
) {
  const queryClient = useQueryClient();
  const common = useTranslations("Common");
  return useMutation({
    mutationFn: fn,
    ...(gcTime !== undefined && { gcTime }),
    onSuccess: () => {
      if (successMessage) toast.success(successMessage);
    },
    // Also after a failure: the list may have changed elsewhere, e.g. a token already revoked.
    onSettled: () => void queryClient.invalidateQueries({ queryKey: KEY }),
    onError: () => toast.error(common("error")),
  });
}

function TokenRow({
  token,
  timeZone,
  onRevoke,
}: {
  token: Token;
  timeZone: string;
  onRevoke: () => void;
}) {
  const t = useTranslations("Settings.aiAccess");
  const locale = useLocale();
  const date = (iso: string) =>
    new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short", timeZone }).format(
      new Date(iso),
    );
  const expired = token.expiresAt !== null && new Date(token.expiresAt) <= new Date();
  return (
    <li className="flex items-start gap-3 text-sm">
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex flex-wrap items-center gap-2">
          <span className="font-medium">{token.name}</span>
          <code className="text-xs text-muted-foreground">{token.prefix}…</code>
          {token.scopes.map((scope) => (
            <span key={scope} className="rounded-full bg-muted px-2 py-0.5 text-xs">
              {t(`scopes.${scope}.short`)}
            </span>
          ))}
          {expired && (
            <span className="rounded-full border px-2 py-0.5 text-xs font-medium">
              {t("expired")}
            </span>
          )}
        </span>
        <span className="text-xs text-muted-foreground">
          {t("created", { date: date(token.createdAt) })} ·{" "}
          {token.lastUsedAt ? t("lastUsed", { date: date(token.lastUsedAt) }) : t("neverUsed")}
          {token.expiresAt && !expired && ` · ${t("expires", { date: date(token.expiresAt) })}`}
        </span>
      </div>
      <Button
        variant="ghost"
        size="icon"
        className="size-8"
        aria-label={t("revokeItem", { name: token.name })}
        onClick={onRevoke}
      >
        <Trash2 />
      </Button>
    </li>
  );
}

/** The secret of a token just created: shown this once, then gone. */
function NewTokenDialog({ token, onClose }: { token: string | null; onClose: () => void }) {
  const t = useTranslations("Settings.aiAccess");
  const field = useRef<HTMLInputElement>(null);
  const copy = async () => {
    if (!field.current) return;
    if (await copyFromField(field.current)) toast.success(t("copied"));
    else toast.error(t("copyFailed"));
  };
  return (
    <Dialog open={token !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        // A stray click or Escape must not throw away the only copy of the token.
        onInteractOutside={(event) => event.preventDefault()}
        onEscapeKeyDown={(event) => event.preventDefault()}
      >
        <DialogHeader>
          <DialogTitle>{t("newToken.title")}</DialogTitle>
          <DialogDescription>{t("newToken.help")}</DialogDescription>
        </DialogHeader>
        <div className="flex gap-2">
          <Input
            ref={field}
            readOnly
            aria-label={t("newToken.field")}
            className="font-mono text-xs"
            value={token ?? ""}
            onFocus={(event) => event.target.select()}
          />
          <Button type="button" variant="outline" onClick={() => void copy()}>
            <Copy /> {t("newToken.copy")}
          </Button>
        </div>
        <DialogFooter>
          <Button type="button" onClick={onClose}>
            {t("newToken.done")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function CreateTokenForm({ onCreated }: { onCreated: (token: string) => void }) {
  const t = useTranslations("Settings.aiAccess");
  const [name, setName] = useState("");
  const [scopes, setScopes] = useState<ApiTokenScope[]>(["read"]);
  // No choice is made for the person: a token that never expires is one they asked for.
  const [expiry, setExpiry] = useState<"never" | "days" | null>(null);
  const [days, setDays] = useState("");
  const create = useAiAccessMutation(
    (input: ApiTokenCreateInput) =>
      api<{ token: string }>("/api/ai-access/tokens", { method: "POST", json: input }),
    undefined,
    // The answer carries the secret: dropped as soon as `reset()` lets go of it.
    0,
  );
  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        const expiresInDays = expiry === "days" ? Number(days) : null;
        create.mutate(
          { name, scopes, expiresInDays },
          {
            onSuccess: ({ token }) => {
              onCreated(token);
              // Keeps the secret out of the query client's memory once it is on screen.
              create.reset();
              setName("");
              setScopes(["read"]);
              setExpiry(null);
              setDays("");
            },
          },
        );
      }}
    >
      <div className="flex flex-col gap-2">
        <Label htmlFor="token-name">{t("tokenName")}</Label>
        <Input
          id="token-name"
          className="sm:max-w-sm"
          value={name}
          placeholder={t("tokenNamePlaceholder")}
          maxLength={60}
          onChange={(event) => setName(event.target.value)}
          required
        />
      </div>
      <fieldset className="flex flex-col gap-1.5">
        <legend className="mb-1.5 text-sm font-medium">{t("expiry")}</legend>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="radio"
            name="token-expiry"
            required
            checked={expiry === "never"}
            onChange={() => setExpiry("never")}
          />
          {t("noExpiry")}
        </label>
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <label className="flex items-center gap-2">
            <input
              type="radio"
              name="token-expiry"
              checked={expiry === "days"}
              onChange={() => setExpiry("days")}
            />
            {t("expiresAfter")}
          </label>
          <Input
            type="number"
            inputMode="numeric"
            min={1}
            max={API_TOKEN_MAX_DAYS}
            step={1}
            className="w-24"
            aria-label={t("expiryDays")}
            value={days}
            required={expiry === "days"}
            disabled={expiry !== "days"}
            onChange={(event) => setDays(event.target.value)}
          />
          <span>{t("daysUnit")}</span>
        </div>
      </fieldset>
      <fieldset className="flex flex-col gap-1.5">
        <legend className="mb-1.5 text-sm font-medium">{t("permissions")}</legend>
        {API_TOKEN_SCOPES.map((scope) => (
          <label key={scope} className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={scopes.includes(scope)}
              disabled={scope === "read"}
              onChange={(event) =>
                setScopes(
                  event.target.checked ? [...scopes, scope] : scopes.filter((s) => s !== scope),
                )
              }
            />
            {t(`scopes.${scope}.long`)}
          </label>
        ))}
      </fieldset>
      <Button
        type="submit"
        className="w-fit"
        disabled={create.isPending || !name.trim() || !expiry}
      >
        {t("create")}
      </Button>
    </form>
  );
}

export function AiAccessSection({ timeZone }: { timeZone: string }) {
  const t = useTranslations("Settings.aiAccess");
  const common = useTranslations("Common");
  const access = useQuery({ queryKey: KEY, queryFn: () => api<AiAccess>("/api/ai-access") });
  const toggle = useAiAccessMutation((enabled: boolean) =>
    api("/api/ai-access", { method: "PATCH", json: { enabled } }),
  );
  const revoke = useAiAccessMutation(
    (id: string) => api(`/api/ai-access/tokens/${id}`, { method: "DELETE" }),
    t("revoked"),
  );
  const [created, setCreated] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<Token | null>(null);

  return (
    <SectionCard title={t("title")} help={t("help")} contentClassName="flex flex-col gap-4">
      {!access.data ? (
        <p className="text-sm text-muted-foreground">
          {access.isError ? common("error") : common("loading")}
        </p>
      ) : (
        <>
          <label className="flex items-center gap-2 text-sm font-medium">
            <input
              type="checkbox"
              checked={access.data.enabled}
              disabled={toggle.isPending}
              onChange={(event) => toggle.mutate(event.target.checked)}
            />
            {t("enabled")}
          </label>
          <div className="flex flex-col gap-2">
            <Label htmlFor="mcp-endpoint">{t("endpoint")}</Label>
            <Input
              id="mcp-endpoint"
              readOnly
              className="font-mono text-xs"
              value={access.data.endpoint}
              onFocus={(event) => event.target.select()}
            />
          </div>
          {!access.data.enabled && access.data.tokens.length > 0 && (
            <p className="text-sm text-muted-foreground">{t("disabledHint")}</p>
          )}
          {access.data.tokens.length > 0 ? (
            <ul className="flex flex-col gap-3" aria-label={t("yourTokens")}>
              {access.data.tokens.map((token) => (
                <TokenRow
                  key={token.id}
                  token={token}
                  timeZone={timeZone}
                  onRevoke={() => setRevoking(token)}
                />
              ))}
            </ul>
          ) : (
            <p className="text-sm text-muted-foreground">{t("noTokens")}</p>
          )}
          <CreateTokenForm onCreated={setCreated} />
        </>
      )}
      <NewTokenDialog token={created} onClose={() => setCreated(null)} />
      <Dialog open={revoking !== null} onOpenChange={(open) => !open && setRevoking(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("revokeTitle", { name: revoking?.name ?? "" })}</DialogTitle>
            <DialogDescription>{t("revokeHelp")}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setRevoking(null)}>
              {common("cancel")}
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={revoke.isPending}
              onClick={() => {
                if (revoking) revoke.mutate(revoking.id, { onSettled: () => setRevoking(null) });
              }}
            >
              {t("revoke")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </SectionCard>
  );
}
