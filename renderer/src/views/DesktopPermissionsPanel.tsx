import React, { useEffect, useState } from "react";
import { useI18n } from "../i18n";
import type { HubSnapshot } from "../types";

export function TimedDesktopGrantPanel({ snapshot }: { snapshot: HubSnapshot }) {
  const { t } = useI18n();
  const grant = snapshot.desktopPermissions?.grant;
  const [now, setNow] = useState(Date.now);
  const [pending, setPending] = useState(false);
  const [failedGrantId, setFailedGrantId] = useState<string>();
  const expiresAt = grant?.expiresAt;
  useEffect(() => {
    if (expiresAt === undefined) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [expiresAt]);

  const remainingSeconds = grant ? Math.max(0, Math.ceil((grant.expiresAt - now) / 1000)) : 0;
  const service = snapshot.mcpBridges.servers.find(item => item.id === grant?.serverId);
  async function revoke(id: string) {
    setPending(true);
    setFailedGrantId(undefined);
    try {
      if (!await window.geminiHub.revokeDesktopGrant(id)) setFailedGrantId(id);
    } catch {
      setFailedGrantId(id);
    } finally {
      setPending(false);
    }
  }

  return (
    <section className="card" aria-label={t("desktop.permissions.grantTitle")}>
      <h2>{t("desktop.permissions.grantTitle")}</h2>
      {grant && remainingSeconds > 0 ? (
        <>
          <p>{t("desktop.permissions.grantScope", { service: service?.name ?? grant.serverId, pairing: grant.pairingTag })}</p>
          <p>{t("desktop.permissions.remaining", {
            minutes: Math.floor(remainingSeconds / 60),
            seconds: String(remainingSeconds % 60).padStart(2, "0"),
          })}</p>
          <button className="btn btn-sm btn-danger" disabled={pending} onClick={() => void revoke(grant.id)}>
            {t("desktop.permissions.revoke")}
          </button>
          {failedGrantId === grant.id && <p role="status">{t("desktop.permissions.revokeFailed")}</p>}
        </>
      ) : <p>{t("desktop.permissions.noGrant")}</p>}
    </section>
  );
}

export function DesktopObservationPanel({ snapshot, onNotify }: {
  snapshot: HubSnapshot;
  onNotify: (message: string) => void;
}) {
  const { t } = useI18n();
  const [serverId, setServerId] = useState("");
  const [pairingId, setPairingId] = useState("");
  const [pending, setPending] = useState(false);
  const services = snapshot.mcpBridges.servers.filter(service => service.enabled && service.desktopControl);
  const permissions = snapshot.desktopPermissions;
  if (!permissions || services.length === 0) return null;
  const service = services.find(item => item.id === serverId);
  const pairing = permissions.pairings.find(item => item.id === pairingId);
  const enabled = permissions.observations.some(item => item.serverId === service?.id && item.pairingId === pairing?.id);

  async function toggle() {
    setPending(true);
    try {
      if (!await window.geminiHub.setDesktopObservation(serverId, pairingId, !enabled)) {
        onNotify(t("desktop.permissions.observationFailed"));
      }
    } catch {
      onNotify(t("desktop.permissions.observationFailed"));
    } finally {
      setPending(false);
    }
  }

  return (
    <section className="card mcp-toolbar-card" aria-label={t("approval.desktop.observe.label")}>
      <h2>{t("approval.desktop.observe.label")}</h2>
      <p>{t("desktop.permissions.observeHint")}</p>
      <div className="mcp-toolbar">
        <label>
          {t("desktop.permissions.service")}
          <select value={service?.id ?? ""} onChange={event => setServerId(event.target.value)} disabled={pending}>
            <option value="">{t("desktop.permissions.selectService")}</option>
            {services.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
        </label>
        <label>
          {t("desktop.permissions.pairing")}
          <select value={pairing?.id ?? ""} onChange={event => setPairingId(event.target.value)} disabled={pending}>
            <option value="">{t("desktop.permissions.selectPairing")}</option>
            {permissions.pairings.map(item => <option key={item.id} value={item.id}>{item.tag}</option>)}
          </select>
        </label>
        <button
          type="button" role="switch" aria-checked={enabled} aria-label={t("approval.desktop.observe.label")}
          className="btn btn-sm"
          disabled={pending || !service || !pairing || (!enabled && !permissions.inspectionConfigured)}
          onClick={() => void toggle()}
        >
          {t(enabled ? "desktop.permissions.observationOn" : "desktop.permissions.observationOff")}
        </button>
      </div>
    </section>
  );
}
