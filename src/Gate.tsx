import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { Locale, Messages } from './i18n';
import { Icon } from './Icon';
import {
  claimPairing,
  fetchDevices,
  fetchOfficeAddress,
  fetchQuarterd,
  quarterdLocalOnly,
  registerQuarterd,
  type QuarterdStatusInfo,
  removeOfficeAddress,
  saveOfficeAddress,
  testOfficeAddress,
  fetchWelcome,
  guessDeviceName,
  revokeDevice,
  saveTokenAndReload,
  startPairing,
  verifyMasterKey,
  type PairedDeviceInfo,
} from './api';

/**
 * The front door. A stranger must understand it in ten seconds:
 * - never set up → "First-time setup" explains the office lives on
 *   their own computer, setup happens there first (subscriptions sign
 *   in there, the key is created there), remote sign-in comes after.
 * - set up, not signed in → three plain paths: start file on the
 *   computer, connect this phone with a QR/six-digit code, or paste
 *   the key (advanced, collapsed). The word "token" never leads.
 */

function isLocalAddress(hostname: string): boolean {
  return (
    hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname.endsWith('.local')
  );
}

export function SignInGate({
  t,
  locale,
  onLocaleChange,
}: {
  t: Messages;
  locale: Locale;
  onLocaleChange: (next: Locale) => void;
}) {
  const [configured, setConfigured] = useState<boolean | null>(null);
  const [code, setCode] = useState('');
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [keyMessage, setKeyMessage] = useState('');
  const [keyBusy, setKeyBusy] = useState(false);
  const pairFromLink = useRef(new URLSearchParams(location.search).get('pair'));

  useEffect(() => {
    let live = true;
    fetchWelcome()
      .then((w) => {
        if (live) setConfigured(w.configured);
      })
      .catch(() => {
        if (live) setConfigured(true); // older server: show sign-in paths
      });
    return () => {
      live = false;
    };
  }, []);

  const claim = useCallback(
    async (value: string) => {
      setBusy(true);
      setMessage('');
      try {
        await claimPairing(value, guessDeviceName());
        // Session cookie is set; reload into the office with a clean URL.
        location.href = '/';
      } catch (err) {
        // The server's pairing errors are English; map by status so a
        // zh-TW gate never shows raw English (or vice versa).
        const status = (err as { status?: number })?.status;
        setMessage(
          status === 401
            ? t.gateCodeMismatch
            : status === 410
              ? t.gateCodeExpired
              : status === 429
                ? t.gateCodeTooMany
                : t.devicesError,
        );
        setBusy(false);
      }
    },
    [t],
  );

  // QR scan lands here with ?pair=123456 — connect immediately, and
  // scrub the one-time code from the address bar either way.
  useEffect(() => {
    const fromLink = pairFromLink.current;
    if (!fromLink) return;
    pairFromLink.current = null;
    const url = new URL(location.href);
    url.searchParams.delete('pair');
    history.replaceState(null, '', url);
    if (/^\d{6}$/.test(fromLink)) {
      setCode(fromLink);
      void claim(fromLink);
    }
  }, [claim]);

  const overInternet = !isLocalAddress(location.hostname);

  return (
    <div className="gate-wrap">
      <main className="gate-card">
        <div className="gate-toprow">
          <span />
          <select
            className="locale-select"
            aria-label="Language"
            value={locale}
            onChange={(e) => onLocaleChange(e.target.value as Locale)}
          >
            <option value="en">English</option>
            <option value="zh-TW">繁體中文</option>
          </select>
        </div>
        <p className="gate-brand">
          <span className="brand-mark" aria-hidden="true">
            <Icon name="building" size={24} />
          </span>
          Agent Quarter
        </p>

        {configured === false ? (
          <>
            <h1>{t.firstTitle}</h1>
            <p className="gate-lede">{t.firstBody}</p>
            <p>
              <a
                className="primary big gate-download"
                href="https://github.com/limulidae/agent-quarter/releases"
                target="_blank"
                rel="noreferrer"
              >
                {t.gateDownload}
              </a>
            </p>
            <ol className="gate-steps">
              {t.firstSteps.map((step, i) => (
                <li key={step}>
                  <span className="gate-step-num" aria-hidden="true">
                    {i + 1}
                  </span>
                  <span>{step}</span>
                </li>
              ))}
            </ol>
            <div className="gate-why">
              <h2>
                <Icon name="key" size={16} /> {t.firstWhyTitle}
              </h2>
              <p>{t.firstWhyBody}</p>
            </div>
            <p className="hint">{t.firstRemoteNote}</p>
          </>
        ) : (
          <>
            <h1>{t.gateTitle}</h1>
            <p className="gate-lede">{t.gateBody}</p>
            {overInternet && (
              <p className="gate-internet">
                <Icon name="lock" size={15} /> {t.gateInternetNote}
              </p>
            )}

            <section className="gate-path">
              <h2>
                <Icon name="home" size={17} /> {t.gatePathComputerTitle}
              </h2>
              <p>{t.gatePathComputerBody}</p>
            </section>

            <section className="gate-path gate-path-phone">
              <h2>
                <Icon name="phone" size={17} /> {t.gatePathPhoneTitle}
              </h2>
              <p>{t.gatePathPhoneBody}</p>
              <form
                className="gate-code-row"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (/^\d{6}$/.test(code.trim())) void claim(code.trim());
                }}
              >
                <input
                  className="gate-code"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  pattern="[0-9]*"
                  maxLength={6}
                  value={code}
                  onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                  placeholder={t.gateCodePlaceholder}
                  aria-label={t.gateCodePlaceholder}
                />
                <button type="submit" className="primary" disabled={busy || code.length !== 6}>
                  {busy ? t.gateCodeChecking : t.gateCodeSubmit}
                </button>
              </form>
              {message && (
                <p className="error" role="alert">
                  {message}
                </p>
              )}
            </section>

            <details
              className="gate-advanced"
              open={advancedOpen}
              onToggle={(e) => setAdvancedOpen((e.target as HTMLDetailsElement).open)}
            >
              <summary>{t.gateAdvanced}</summary>
              <p className="hint">{t.gateAdvancedBody}</p>
              <form
                className="gate-code-row"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!key.trim() || keyBusy) return;
                  setKeyBusy(true);
                  setKeyMessage('');
                  void verifyMasterKey(key).then((verdict) => {
                    if (verdict === 'ok') {
                      saveTokenAndReload(key);
                      return;
                    }
                    setKeyBusy(false);
                    setKeyMessage(verdict === 'wrong' ? t.gateWrongKey : t.connectError);
                  });
                }}
              >
                <input
                  type="password"
                  autoComplete="off"
                  value={key}
                  onChange={(e) => setKey(e.target.value)}
                  placeholder={t.gateKeyPlaceholder}
                  aria-label={t.gateKeyPlaceholder}
                />
                <button type="submit" className="primary" disabled={!key.trim() || keyBusy}>
                  {t.gateKeySubmit}
                </button>
              </form>
              {keyMessage && (
                <p className="error" role="alert">
                  {keyMessage}
                </p>
              )}
            </details>
          </>
        )}
      </main>
    </div>
  );
}

/** Signed-in drawer: show a pairing QR/code and manage paired devices. */
export function DevicesDrawer({ t, onClose }: { t: Messages; onClose: () => void }) {
  const [devices, setDevices] = useState<PairedDeviceInfo[] | null>(null);
  const [pairing, setPairing] = useState<{ code: string; expiresAt: string } | null>(null);
  const [qrSvg, setQrSvg] = useState('');
  const [address, setAddress] = useState(location.origin);
  const [secondsLeft, setSecondsLeft] = useState(0);
  const [error, setError] = useState('');
  const [savedAddress, setSavedAddress] = useState<string | null>(null);
  const [addressInput, setAddressInput] = useState('');
  const [addressMessage, setAddressMessage] = useState('');
  const [addressError, setAddressError] = useState('');
  const [addressBusy, setAddressBusy] = useState(false);
  const [quarterd, setQuarterd] = useState<QuarterdStatusInfo | null>(null);
  const [pairingCode, setPairingCode] = useState('');
  const [quarterdMessage, setQuarterdMessage] = useState('');
  const [quarterdError, setQuarterdError] = useState('');
  const [quarterdBusy, setQuarterdBusy] = useState(false);

  const refresh = useCallback(async () => {
    try {
      setDevices((await fetchDevices()).devices);
    } catch {
      setError(t.devicesError);
    }
  }, [t]);

  useEffect(() => {
    // Load the device list when the drawer opens.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void refresh();
    // The saved office web address drives the QR code: a phone scans
    // the tunnel/VPN address, not this computer's localhost.
    void fetchOfficeAddress()
      .then(({ address: saved }) => {
        if (saved) {
          setSavedAddress(saved);
          setAddressInput(saved);
          setAddress(saved);
        }
      })
      .catch(() => {
        /* older server: manual address field still works */
      });
    void fetchQuarterd()
      .then(setQuarterd)
      .catch(() => {
        /* older server: quarterd section stays hidden */
      });
  }, [refresh]);

  const addressFailure = (err: unknown) => {
    const e = err as { status?: number; errorCode?: string };
    if (e?.status === 403) return t.officeAddressMasterOnly;
    if (e?.errorCode && t.officeAddressErrors[e.errorCode]) return t.officeAddressErrors[e.errorCode];
    return t.devicesError;
  };

  const saveAddress = async () => {
    setAddressBusy(true);
    setAddressError('');
    setAddressMessage('');
    try {
      const { address: saved } = await saveOfficeAddress(addressInput.trim());
      setSavedAddress(saved);
      setAddressInput(saved);
      setAddress(saved);
      setAddressMessage(t.officeAddressSaved(saved));
    } catch (err) {
      setAddressError(addressFailure(err));
    } finally {
      setAddressBusy(false);
    }
  };

  const removeAddress = async () => {
    if (!window.confirm(t.officeAddressRemoveConfirm)) return;
    setAddressBusy(true);
    setAddressError('');
    setAddressMessage('');
    try {
      await removeOfficeAddress();
      setSavedAddress(null);
      setAddressInput('');
      setAddress(location.origin);
      setAddressMessage(t.officeAddressRemoved);
    } catch (err) {
      setAddressError(addressFailure(err));
    } finally {
      setAddressBusy(false);
    }
  };

  const testAddress = async () => {
    setAddressBusy(true);
    setAddressError('');
    setAddressMessage('');
    try {
      const result = await testOfficeAddress();
      setAddressMessage(t.officeAddressProbe[result.kind] ?? result.detail);
    } catch (err) {
      setAddressError(addressFailure(err));
    } finally {
      setAddressBusy(false);
    }
  };

  const quarterdFailure = (err: unknown) => {
    const e = err as { status?: number; errorCode?: string };
    if (e?.status === 403) return t.quarterdMasterOnly;
    if (e?.errorCode && t.quarterdErrors[e.errorCode]) return t.quarterdErrors[e.errorCode];
    return t.devicesError;
  };

  const register = async () => {
    setQuarterdBusy(true);
    setQuarterdError('');
    setQuarterdMessage('');
    try {
      const status = await registerQuarterd(pairingCode.trim());
      setQuarterd(status);
      setPairingCode('');
      setQuarterdMessage(t.quarterdRegistered(status.server?.name ?? ''));
    } catch (err) {
      setQuarterdError(quarterdFailure(err));
    } finally {
      setQuarterdBusy(false);
    }
  };

  const disconnect = async () => {
    if (!window.confirm(t.quarterdDisconnectConfirm)) return;
    setQuarterdBusy(true);
    setQuarterdError('');
    setQuarterdMessage('');
    try {
      setQuarterd(await quarterdLocalOnly());
      setQuarterdMessage(t.quarterdDisconnected);
    } catch (err) {
      setQuarterdError(quarterdFailure(err));
    } finally {
      setQuarterdBusy(false);
    }
  };

  useEffect(() => {
    if (!pairing) return;
    const tick = () =>
      setSecondsLeft(Math.max(0, Math.round((Date.parse(pairing.expiresAt) - Date.now()) / 1000)));
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [pairing]);

  // Re-render the QR whenever the code or the (editable) address changes.
  useEffect(() => {
    if (!pairing) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setQrSvg('');
      return;
    }
    let live = true;
    void import('qrcode-generator').then((mod) => {
      if (!live) return;
      const qr = mod.default(0, 'M');
      qr.addData(`${address.replace(/\/$/, '')}/?pair=${pairing.code}`);
      qr.make();
      setQrSvg(qr.createSvgTag({ cellSize: 6, margin: 12, scalable: true }));
    });
    return () => {
      live = false;
    };
  }, [pairing, address]);

  const showCode = async () => {
    setError('');
    try {
      setPairing(await startPairing());
    } catch {
      setError(t.devicesError);
    }
  };

  const localOnly = (() => {
    try {
      return isLocalAddress(new URL(address).hostname);
    } catch {
      return false;
    }
  })();

  return createPortal(
    <div className="drawer-overlay" role="dialog" aria-modal="true" aria-label={t.devicesTitle}>
      <div className="drawer devices-drawer">
        <div className="drawer-head">
          <h2>
            <Icon name="phone" size={18} /> {t.devicesTitle}
          </h2>
          <button type="button" className="ghost" onClick={onClose} aria-label={t.close}>
            ✕
          </button>
        </div>
        <p className="hint">{t.devicesBody}</p>
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}

        {!pairing || secondsLeft === 0 ? (
          <>
            {pairing && <p className="hint">{t.devicesExpired}</p>}
            <button type="button" className="primary big" onClick={() => void showCode()}>
              {t.devicesShowCode}
            </button>
          </>
        ) : (
          <div className="pairing-show">
            {/* QR svg is generated locally from our own code+address. */}
            <div className="pairing-qr" dangerouslySetInnerHTML={{ __html: qrSvg }} />
            <p className="pairing-code" aria-label={pairing.code}>
              {pairing.code.slice(0, 3)} {pairing.code.slice(3)}
            </p>
            <p className="hint">
              {t.devicesCodeHint} · {t.devicesExpires(secondsLeft)}
            </p>
            <label className="pairing-address">
              {t.devicesAddressLabel}
              <input value={address} onChange={(e) => setAddress(e.target.value)} inputMode="url" />
            </label>
            {localOnly && (
              <p className="gate-internet">
                <Icon name="alert" size={15} /> {t.devicesLocalWarning}
              </p>
            )}
          </div>
        )}

        <section className="office-address">
          <h3>{t.officeAddressTitle}</h3>
          <p className="hint">{t.officeAddressBody}</p>
          {savedAddress && <p className="hint">{t.officeAddressCurrent(savedAddress)}</p>}
          <form
            className="gate-code-row"
            onSubmit={(e) => {
              e.preventDefault();
              if (addressInput.trim() && !addressBusy) void saveAddress();
            }}
          >
            <input
              value={addressInput}
              onChange={(e) => setAddressInput(e.target.value)}
              placeholder={t.officeAddressPlaceholder}
              aria-label={t.officeAddressTitle}
              inputMode="url"
              autoComplete="off"
            />
            <button type="submit" className="primary" disabled={!addressInput.trim() || addressBusy}>
              {t.officeAddressSave}
            </button>
          </form>
          {savedAddress && (
            <p className="office-address-actions">
              <button
                type="button"
                className="ghost small"
                disabled={addressBusy}
                onClick={() => void testAddress()}
              >
                {addressBusy ? t.officeAddressTesting : t.officeAddressTest}
              </button>
              <button
                type="button"
                className="ghost small danger"
                disabled={addressBusy}
                onClick={() => void removeAddress()}
              >
                {t.officeAddressRemove}
              </button>
            </p>
          )}
          {addressMessage && (
            <p className="hint" role="status">
              {addressMessage}
            </p>
          )}
          {addressError && (
            <p className="error" role="alert">
              {addressError}
            </p>
          )}
        </section>

        {quarterd && (
          <section className="office-address quarterd-section">
            <h3>{t.quarterdTitle}</h3>
            <p className="hint">{t.quarterdBody}</p>
            <div className="quarterd-choices">
              <div className={quarterd.mode === 'local-only' ? 'quarterd-choice active' : 'quarterd-choice'}>
                <strong>{t.quarterdLocalTitle}</strong>
                <p className="hint">{t.quarterdLocalBody}</p>
              </div>
              <div className={quarterd.mode === 'remote' ? 'quarterd-choice active' : 'quarterd-choice'}>
                <strong>{t.quarterdRemoteTitle}</strong>
                <p className="hint">{t.quarterdRemoteBody}</p>
              </div>
            </div>
            <p className="hint" role="status">
              {quarterd.mode === 'remote' && quarterd.server
                ? t.quarterdCurrentRemote(quarterd.server.name, quarterd.server.url)
                : t.quarterdCurrentLocal}{' '}
              {t.quarterdState[quarterd.state] ?? quarterd.state}
              {quarterd.mode === 'remote' && <> {t.quarterdBrains(quarterd.brains.join(', '))}</>}
            </p>
            {quarterd.mode === 'local-only' ? (
              <form
                className="gate-code-row"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (pairingCode.trim() && !quarterdBusy) void register();
                }}
              >
                <input
                  value={pairingCode}
                  onChange={(e) => setPairingCode(e.target.value)}
                  placeholder={t.quarterdPairingPlaceholder}
                  aria-label={t.quarterdPairingLabel}
                  autoComplete="off"
                />
                <button type="submit" className="primary" disabled={!pairingCode.trim() || quarterdBusy}>
                  {t.quarterdRegister}
                </button>
              </form>
            ) : (
              <p className="office-address-actions">
                <button
                  type="button"
                  className="ghost small danger"
                  disabled={quarterdBusy}
                  onClick={() => void disconnect()}
                >
                  {t.quarterdDisconnect}
                </button>
              </p>
            )}
            <p className="hint">{t.quarterdTerms}</p>
            {quarterdMessage && (
              <p className="hint" role="status">
                {quarterdMessage}
              </p>
            )}
            {quarterdError && (
              <p className="error" role="alert">
                {quarterdError}
              </p>
            )}
          </section>
        )}

        <h3>{t.devicesListTitle}</h3>
        {devices === null ? (
          <p className="hint">{t.devicesLoading}</p>
        ) : devices.length === 0 ? (
          <p className="hint">{t.devicesNone}</p>
        ) : (
          <ul className="device-list">
            {devices.map((d) => (
              <li key={d.id}>
                <span className="device-main">
                  <strong>
                    {d.name}
                    {d.current && <span className="pill"> {t.devicesThis}</span>}
                  </strong>
                  <span className="hint">
                    {t.devicesPairedOn(new Date(d.createdAt).toLocaleDateString())}
                  </span>
                </span>
                <button
                  type="button"
                  className="ghost small danger"
                  onClick={() => {
                    if (!window.confirm(t.devicesRevokeConfirm(d.name))) return;
                    void revokeDevice(d.id)
                      .then(refresh)
                      .catch(() => setError(t.devicesError));
                  }}
                >
                  {t.devicesRevoke}
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>,
    document.body,
  );
}
