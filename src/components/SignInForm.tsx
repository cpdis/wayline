import { useEffect, useRef, useState } from 'react';
import { Check, Cloud, Mail } from 'lucide-react';
import { OTP_CODE_LENGTH } from '../lib/savedRoutes';

const RESEND_COOLDOWN_MS = 30_000;
const clock = () => Date.now();

/** Auth errors come back as raw provider strings ("Token has expired or is invalid"). */
function friendlyCodeError(raw: string): string {
  if (/rate|too many|security purposes/i.test(raw)) return 'Too many tries. Wait a minute, then try again.';
  if (/expired|invalid|token|otp/i.test(raw)) {
    return "That code didn't work or has expired. Check the digits, or send a new code.";
  }
  if (/network|fetch|failed to/i.test(raw)) return "Couldn't reach the sign-in service. Check your connection and try again.";
  return raw;
}

function friendlySendError(raw: string): string {
  if (/rate|too many|security purposes/i.test(raw)) return 'A code was sent very recently. Wait a minute, then try again.';
  if (/invalid.*email|email.*invalid|valid email/i.test(raw)) return "That email address doesn't look right.";
  if (/network|fetch|failed to/i.test(raw)) return "Couldn't reach the sign-in service. Check your connection and try again.";
  return raw;
}

interface SignInFormProps {
  onSendMagicLink: (email: string) => Promise<{ error: string | null }>;
  onVerifyEmailCode: (email: string, code: string) => Promise<{ error: string | null }>;
  onNotify: (message: string) => void;
  /** Heading of the email step. */
  title?: string;
  /** Small print under the heading. */
  hint?: string;
  /** Told when the code step opens or closes (My routes hides its list meanwhile). */
  onCodeStepChange?: (active: boolean) => void;
}

/**
 * Email-code sign-in, used by My routes and Settings. Built from a div, not a form, so it can sit
 * inside the Settings form; Enter in either field runs the step's main button.
 */
export function SignInForm({
  onSendMagicLink,
  onVerifyEmailCode,
  onNotify,
  title = 'Sync routes across phone & desktop',
  hint,
  onCodeStepChange,
}: SignInFormProps) {
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [sentToEmail, setSentToEmail] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [resendAt, setResendAt] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const codeRef = useRef<HTMLInputElement | null>(null);
  const resendIn = Math.max(0, Math.ceil((resendAt - now) / 1000));

  useEffect(() => {
    if (resendAt <= Date.now()) return;
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [resendAt]);

  useEffect(() => {
    if (sentToEmail) codeRef.current?.focus();
    onCodeStepChange?.(Boolean(sentToEmail));
  }, [sentToEmail, onCodeStepChange]);

  const send = async () => {
    if (busy || !email.trim()) return;
    setAuthError(null);
    setBusy(true);
    try {
      const res = await onSendMagicLink(email);
      if (res.error) {
        setAuthError(friendlySendError(res.error));
      } else {
        setSentToEmail(email.trim().toLowerCase());
        setCode('');
        const t = clock();
        setResendAt(t + RESEND_COOLDOWN_MS);
        setNow(t);
      }
    } finally {
      setBusy(false);
    }
  };

  const resend = async () => {
    if (!sentToEmail || resendIn > 0 || busy) return;
    setAuthError(null);
    setBusy(true);
    try {
      const res = await onSendMagicLink(sentToEmail);
      if (res.error) {
        setAuthError(friendlySendError(res.error));
      } else {
        setCode('');
        const t = clock();
        setResendAt(t + RESEND_COOLDOWN_MS);
        setNow(t);
        onNotify(`New code sent to ${sentToEmail}`);
      }
    } finally {
      setBusy(false);
    }
  };

  const verify = async () => {
    if (!sentToEmail || busy || code.length < OTP_CODE_LENGTH) return;
    setAuthError(null);
    setBusy(true);
    try {
      const res = await onVerifyEmailCode(sentToEmail, code);
      if (res.error) {
        setAuthError(friendlyCodeError(res.error));
      } else {
        setSentToEmail(null);
        setEmail('');
        setCode('');
        onNotify('Signed in. Your saved routes are now synced.');
      }
    } finally {
      setBusy(false);
    }
  };

  const onEnter = (run: () => void) => (e: React.KeyboardEvent) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      run();
    }
  };

  if (sentToEmail) {
    return (
      <div className="signin-form" role="group" aria-label="Enter sign-in code">
        <div className="signin-head">
          <Mail size={14} className="signin-head-icon" />
          <span className="signin-head-text">
            Code sent to <strong>{sentToEmail}</strong>
          </span>
        </div>
        <label className="signin-label" htmlFor="otp-code-input">
          {OTP_CODE_LENGTH}-digit code from the email
        </label>
        <div className="signin-row">
          <input
            ref={codeRef}
            id="otp-code-input"
            className={`text-input mono signin-code-input ${authError ? 'invalid' : ''}`}
            inputMode="numeric"
            autoComplete="one-time-code"
            maxLength={OTP_CODE_LENGTH}
            value={code}
            onChange={(e) => {
              setCode(e.target.value.replace(/\D+/g, ''));
              if (authError) setAuthError(null);
            }}
            onKeyDown={onEnter(() => void verify())}
            placeholder={'12345678'.slice(0, OTP_CODE_LENGTH)}
            aria-invalid={authError ? true : undefined}
            aria-describedby={authError ? 'otp-error-text' : undefined}
          />
          <button
            id="verify-otp-btn"
            type="button"
            className="hud-btn primary"
            disabled={busy || code.length < OTP_CODE_LENGTH}
            onClick={() => void verify()}
          >
            <Check size={14} />
            <span>{busy ? 'Verifying…' : 'Verify'}</span>
          </button>
        </div>
        {authError && (
          <div id="otp-error-text" className="signin-error" role="alert">
            {authError}
          </div>
        )}
        {/* One line of quiet links, the same at every width. */}
        <div className="signin-links">
          <button
            id="resend-otp-btn"
            type="button"
            className="signin-text-btn"
            disabled={busy || resendIn > 0}
            onClick={() => void resend()}
          >
            {resendIn > 0 ? `Send a new code in ${resendIn}s` : 'Send a new code'}
          </button>
          <span aria-hidden="true">·</span>
          <button
            id="change-email-btn"
            type="button"
            className="signin-text-btn"
            onClick={() => {
              setSentToEmail(null);
              setAuthError(null);
            }}
          >
            Use a different email
          </button>
        </div>
        <div className="field-hint">Not there? Check your spam folder.</div>
      </div>
    );
  }

  return (
    <div className="signin-form" role="group" aria-label="Sign in">
      <div className="signin-head">
        <Cloud size={14} className="signin-head-icon" />
        <span className="signin-head-text">{title}</span>
      </div>
      <div className="field-hint">
        No password needed. We&apos;ll email you an {OTP_CODE_LENGTH}-digit sign-in code.
        {hint ? ` ${hint}` : ''}
      </div>
      <label className="signin-label" htmlFor="magic-link-email-input">
        Email address
      </label>
      <div className="signin-row stack-narrow">
        <input
          id="magic-link-email-input"
          type="email"
          className={`text-input ${authError ? 'invalid' : ''}`}
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          onKeyDown={onEnter(() => void send())}
          placeholder="you@example.com"
          autoComplete="email"
          aria-invalid={authError ? true : undefined}
        />
        <button
          id="send-magic-link-btn"
          type="button"
          className="hud-btn primary"
          disabled={busy || !email.trim()}
          onClick={() => void send()}
        >
          <Mail size={14} />
          <span>{busy ? 'Sending…' : 'Send code'}</span>
        </button>
      </div>
      {authError && (
        <div className="signin-error" role="alert">
          {authError}
        </div>
      )}
    </div>
  );
}
