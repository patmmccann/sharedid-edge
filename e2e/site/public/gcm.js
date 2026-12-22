// The e2e page's Google Consent Mode, for Prebid.js's consentManagementGcm (consentManagement.gcm), which reads it from
// the dataLayer as gtag does and, with pixelConsent: true, sends each signal to pixelUrl as gcm_<signal>; gcmControl
// enforces it in Prebid.js. The page picks a scenario with ?gcm=<name>; without it, the page sets no Consent Mode and
// Prebid.js gets no Consent Mode data. See e2e/AGENTS.md.
//   granted:          every signal granted.
//   adUserDataDenied: ad_user_data denied, the others granted.
//   adStorageDenied:  ad_storage denied, the others granted.
window.SID_E2E_GCM = (function () {
  var scenarios = {
    granted: { ad_storage: 'granted', analytics_storage: 'granted', ad_user_data: 'granted', ad_personalization: 'granted' },
    adUserDataDenied: { ad_storage: 'granted', analytics_storage: 'granted', ad_user_data: 'denied', ad_personalization: 'granted' },
    adStorageDenied: { ad_storage: 'denied', analytics_storage: 'granted', ad_user_data: 'granted', ad_personalization: 'granted' }
  };
  var name = new URLSearchParams(location.search).get('gcm');
  if (name === null) return undefined;
  if (!(name in scenarios)) throw new Error('unknown Consent Mode scenario: ' + name);
  // gtag's own snippet: commands go on the dataLayer as `arguments` objects, which is what Consent Mode readers take.
  window.dataLayer = window.dataLayer || [];
  window.gtag = function () { window.dataLayer.push(arguments); };
  window.gtag('consent', 'default', scenarios[name]);
  return scenarios[name];
})();
