// Vault Recall — Privacy Policy Consent Gate (Step 2)
// Checks Supabase for a current-version consent row before cloud sync / AI.
// Guests are exempt (local-only, no cloud data, no AI).
// Fail-closed: if the check cannot complete, cloud features stay blocked.

(function () {
  const POLICY_VERSION = '2026-12';
  let cachedUserId = null;
  let cachedOk = false;

  async function fetchConsentRow(supabase, userId) {
    const { data, error } = await supabase
      .from('user_consents')
      .select('policy_version, privacy_accepted_at')
      .eq('user_id', userId)
      .maybeSingle();
    if (error) throw error;
    return data;
  }

  async function recordConsent(supabase, userId) {
    const { error } = await supabase
      .from('user_consents')
      .upsert(
        {
          user_id: userId,
          policy_version: POLICY_VERSION,
          privacy_accepted_at: new Date().toISOString(),
        },
        { onConflict: 'user_id' }
      );
    if (error) throw error;
  }

  function showConsentModal(onAgree) {
    const modal = document.getElementById('privacy-consent-modal');
    if (!modal) return;
    modal.classList.add('visible');
    modal.setAttribute('aria-hidden', 'false');
    const agreeBtn = document.getElementById('privacy-consent-agree');
    const laterBtn = document.getElementById('privacy-consent-later');
    const cleanup = () => {
      agreeBtn?.removeEventListener('click', onAgreeClick);
      laterBtn?.removeEventListener('click', onLaterClick);
    };
    const onAgreeClick = async () => {
      agreeBtn.disabled = true;
      try {
        await onAgree();
        modal.classList.remove('visible');
        modal.setAttribute('aria-hidden', 'true');
      } catch (err) {
        console.error('Consent could not be recorded:', err);
        agreeBtn.disabled = false;
      } finally {
        cleanup();
      }
    };
    const onLaterClick = () => {
      modal.classList.remove('visible');
      modal.setAttribute('aria-hidden', 'true');
      cleanup();
    };
    agreeBtn?.addEventListener('click', onAgreeClick);
    laterBtn?.addEventListener('click', onLaterClick);

    const readLink = document.getElementById('privacy-consent-read');
    const onReadClick = (e) => {
      e.preventDefault();
      modal.classList.remove('visible');
      modal.setAttribute('aria-hidden', 'true');
      if (typeof window.setState === 'function') window.setState({ viewMode: 'privacy' });
      const backBtn = document.getElementById('privacy-back-btn');
      if (backBtn && !backBtn.dataset.consentReturn) {
        backBtn.dataset.consentReturn = '1';
        backBtn.addEventListener('click', () => {
          setTimeout(() => {
            modal.classList.add('visible');
            modal.setAttribute('aria-hidden', 'false');
          }, 50);
        });
      }
    };
    readLink?.addEventListener('click', onReadClick);
  }

  // Returns true when cloud sync / AI may proceed for this user.
  // supabase: the app's Supabase client. user: signed-in user or null (guest).
  async function ensurePrivacyConsent(supabase, user) {
    if (!user) return true; // guest: local-only, exempt
    if (cachedUserId === user.id && cachedOk) return true;
    try {
      const row = await fetchConsentRow(supabase, user.id);
      if (row && row.policy_version === POLICY_VERSION) {
        cachedUserId = user.id;
        cachedOk = true;
        return true;
      }
      // Missing or stale consent: prompt, block until recorded.
      showConsentModal(async () => {
        await recordConsent(supabase, user.id);
        cachedUserId = user.id;
        cachedOk = true;
        window.dispatchEvent(new CustomEvent('privacy-consent-granted'));
      });
      return false;
    } catch (err) {
      console.error('Consent check failed; cloud features blocked:', err);
      return false; // fail-closed
    }
  }



  // Pre-warm: render the privacy view once during idle time so the first
  // click on the policy link is instant instead of paying first-layout cost.
  function prewarmPrivacyView() {
    const el = document.getElementById('privacy-workspace');
    if (!el) return;
    const prev = { display: el.style.display, visibility: el.style.visibility, position: el.style.position };
    el.style.display = 'block';
    el.style.visibility = 'hidden';
    el.style.position = 'absolute';
    void el.offsetHeight; // force layout now
    el.style.display = prev.display;
    el.style.visibility = prev.visibility;
    el.style.position = prev.position;
  }
  if (typeof window.requestIdleCallback === 'function') {
    window.requestIdleCallback(prewarmPrivacyView, { timeout: 3000 });
  } else {
    setTimeout(prewarmPrivacyView, 1500);
  }

  window.ensurePrivacyConsent = ensurePrivacyConsent;
  window.PRIVACY_POLICY_VERSION = POLICY_VERSION;
})();
