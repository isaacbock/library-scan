// Messages for everyone using the extension, switched on from PostHog without
// a new release. Two feature flags, each with a JSON payload (plain text only):
//
//   status-banner    A banner across the top; everything keeps working.
//   status-shutdown  For when scans can't work at all. The popup shows only
//                    this message, and scans and the icon's badge stop until
//                    the flag is off again. Wins over the banner.
//
// Payload:
//   title        Short headline (optional)
//   message      What's going on, and what happens next
//   link         Optional https:// or mailto: link, with link_text as its label
//   max_version  Optional: hide it from versions newer than this, once a
//                release fixes the problem
//
// Checked when the popup opens and when a scan starts. The last answer is kept
// in chrome.storage.local.statusMessage. If PostHog can't be reached for a
// day, it's dropped, so nobody stays locked out. Shared by the popup and the
// service worker; needs analytics.js first.
var StatusMessage = (function () {
	var BANNER_FLAG = "status-banner";
	var SHUTDOWN_FLAG = "status-shutdown";
	var MAX_AGE_MS = 24 * 60 * 60 * 1000;

	/** Whether version a is newer than b ("2.1.10" is newer than "2.1.9"). */
	function isNewer(a, b) {
		var x = String(a).split(".").map(Number);
		var y = String(b).split(".").map(Number);
		for (var i = 0; i < Math.max(x.length, y.length); i++) {
			if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
		}
		return false;
	}

	/**
	 * Check a payload, keeping only what's safe to show.
	 *
	 * @param {string|null} json  Payload text from PostHog
	 * @returns {{title: string, message: string, link: string|null, linkText: string}|null}
	 */
	function parse(json) {
		var payload;
		try {
			payload = JSON.parse(json);
		} catch (e) {
			return null;
		}
		if (!payload || typeof payload.message !== "string" || !payload.message.trim()) return null;
		if (payload.max_version && isNewer(chrome.runtime.getManifest().version, payload.max_version)) return null;
		function text(value, max) {
			return typeof value === "string" ? value.trim().slice(0, max) : "";
		}
		return {
			title: text(payload.title, 80),
			message: text(payload.message, 400),
			link: /^(https:\/\/|mailto:)/i.test(payload.link) ? String(payload.link) : null,
			linkText: text(payload.link_text, 40) || "Learn more",
		};
	}

	/**
	 * The messages switched on as of the last check.
	 *
	 * @returns {Promise<{banner: Object|null, shutdown: Object|null, checkedAt: number}>}
	 */
	function get() {
		return new Promise(function (resolve) {
			chrome.storage.local.get(["statusMessage", "statusCheckedAt"], function (r) {
				var saved = r.statusMessage || {};
				resolve({ banner: parse(saved.banner), shutdown: parse(saved.shutdown), checkedAt: r.statusCheckedAt || 0 });
			});
		});
	}

	/**
	 * Ask PostHog what's switched on now, and save it. Never rejects.
	 *
	 * @returns {Promise<Object>}  Same as get()
	 */
	function refresh() {
		return Analytics.fetchFlagPayloads([BANNER_FLAG, SHUTDOWN_FLAG]).then(function (payloads) {
			return new Promise(function (resolve) {
				chrome.storage.local.set({
					statusMessage: { banner: payloads[BANNER_FLAG], shutdown: payloads[SHUTDOWN_FLAG] },
					statusCheckedAt: Date.now(),
				}, resolve);
			});
		}).catch(function () {
			return get().then(function (status) {
				if (Date.now() - status.checkedAt > MAX_AGE_MS) return chrome.storage.local.remove("statusMessage");
			});
		}).then(get);
	}

	return { get: get, refresh: refresh };
})();
