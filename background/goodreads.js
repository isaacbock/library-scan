// Reads Goodreads shelves for the background scan.
//
// Goodreads retired its shelf RSS feeds (every /review/list_rss/ URL returns
// 404 since Oct 27, 2026), requires sign-in for the shelf list pages, and
// since mid-December 2026 answers background requests for profile and shelf
// pages with a browser check (an empty 202). So scans use only the public
// shelf "custom widget" (/review/custom_widget/<id>), which returns up to 100
// books (title + author) per request in a chosen sort order.
//
// A larger shelf is read by asking the widget for it in several sort orders,
// then in random order, until requests stop finding new books. Books are
// matched across requests by their Goodreads review ID.
//
// Shelf names and counts come from the profile page when the user has it open
// in a tab (see goodreads-detect.js); scans don't depend on them.
//
// Exposes a global `Goodreads` (loaded with importScripts in the service
// worker and as a content script; also loadable in Node for tests).
var Goodreads = (function () {
	var WIDGET_BOOKS_PER_REQUEST = 100;

	// Deterministic sort orders tried first: each returns a different slice
	// of a large shelf. Shelves of up to 200 books are complete after the
	// first two.
	var WIDGET_SORTS = [
		["date_added", "d"], ["date_added", "a"],
		["title", "a"], ["title", "d"],
		["author", "a"], ["author", "d"],
		["avg_rating", "d"], ["avg_rating", "a"],
		["num_pages", "d"], ["num_pages", "a"],
		["date_pub", "a"], ["date_pub", "d"],
		["num_ratings", "d"], ["num_ratings", "a"],
	];

	// Hard cap per shelf: enough for nearly all of a 3,000-book shelf
	var MAX_REQUESTS_PER_SHELF = 240;

	// Widget requests in flight at once
	var PARALLEL_REQUESTS = 4;

	// Stop once this many random-order requests in a row find nothing new:
	// each one samples 100 books, so by then few if any are missing. Fewer are
	// needed once the shelf's last known count is reached.
	var STALE_REQUESTS = 12;
	var STALE_REQUESTS_AT_COUNT = 4;

	// Failed requests tolerated per shelf before giving up on the rest
	var MAX_FAILED_REQUESTS = 3;

	var NAMED_ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", lrm: "", rlm: "" };

	/**
	 * Decode HTML entities (&amp; &#39; &#x2019; ...). DOMParser isn't
	 * available in service workers.
	 *
	 * @param {string} s
	 * @returns {string}
	 */
	function decodeEntities(s) {
		return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, function (m, code) {
			if (code[0] === "#") {
				var n = code[1] === "x" || code[1] === "X" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
				return n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
			}
			var name = code.toLowerCase();
			return Object.hasOwn(NAMED_ENTITIES, name) ? NAMED_ENTITIES[name] : m;
		});
	}

	/** Strip tags, decode entities and collapse whitespace. */
	function cleanText(html) {
		return decodeEntities(html.replace(/<[^>]*>/g, "")).replace(/[\u200e\u200f]/g, "").replace(/\s+/g, " ").trim();
	}

	/**
	 * Pull the HTML out of a widget response, which is JavaScript of the form
	 * `var widget_code = '...escaped html...'`.
	 *
	 * @param {string} js
	 * @returns {string|null} The widget HTML, or null if the response isn't a widget
	 */
	function extractWidgetHTML(js) {
		var match = js.match(/var\s+widget_code\s*=\s*'((?:[^'\\]|\\[\s\S])*)'/);
		if (!match) return null;
		return match[1].replace(/\\(u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|[\s\S])/g, function (m, c) {
			if (c.length > 1) return String.fromCharCode(parseInt(c.slice(1), 16));
			if (c === "n") return "\n";
			if (c === "t") return "\t";
			if (c === "r") return "";
			return c;
		});
	}

	/**
	 * Parse a custom-widget response.
	 *
	 * @param {string} js  Raw response text
	 * @returns {{ok: boolean, notConfigured: boolean, containers: number,
	 *            books: {reviewId: string, title: string, author: string}[]}}
	 *   ok is false when the response isn't a widget at all; notConfigured
	 *   means Goodreads refused the widget (private or missing profile).
	 */
	function parseWidget(js) {
		var html = extractWidgetHTML(js);
		if (html === null) return { ok: false, notConfigured: false, containers: 0, books: [] };
		var books = [];
		var parts = html.split(/<div class="gr_custom_each_container_\w*">/).slice(1);
		parts.forEach(function (part) {
			var titleMatch = part.match(/gr_custom_title_\w*">\s*<a[^>]*href="[^"]*?\/review\/show\/(\d+)[^"]*"[^>]*>([\s\S]*?)<\/a>/);
			var authorMatch = part.match(/gr_custom_author_\w*">[\s\S]*?<a[^>]*>([\s\S]*?)<\/a>/);
			if (!titleMatch || !authorMatch) return;
			var title = cleanText(titleMatch[2]);
			var author = cleanText(authorMatch[1]);
			if (title && author) books.push({ reviewId: titleMatch[1], title: title, author: author });
		});
		return {
			ok: true,
			notConfigured: parts.length === 0 && /widget\s+is\s+not\s+correct/i.test(html),
			containers: parts.length,
			books: books,
		};
	}

	/**
	 * Parse the shelf list (names and exact counts) from a profile page. Reader
	 * profiles and author profiles (Goodreads sends authors' /user/show/ pages
	 * to their author page) both link each shelf as "name (count)".
	 *
	 * @param {string} html         Profile page HTML
	 * @param {string} goodreadsID  Only shelves of this user count
	 * @returns {{shelves: string[], counts: Object<string, number>}}
	 */
	function parseProfileShelves(html, goodreadsID) {
		var shelves = [];
		var counts = {};
		var re = /<a\b[^>]*href="[^"]*\/review\/list\/(\d+)[^"?]*\?(?:[^"]*&(?:amp;)?)?(?:shelf|tag)=([^"&]+)[^"]*"[^>]*>([\s\S]*?)<\/a>/g;
		var match;
		while ((match = re.exec(html)) !== null) {
			if (goodreadsID && match[1] !== String(goodreadsID)) continue;
			// Shelf links read "name (count)"; other links to a shelf
			// ("favorite books", "More...") don't
			var countMatch = cleanText(match[3]).match(/\(([\d,]+)\)$/);
			if (!countMatch) continue;
			var name;
			try {
				name = decodeURIComponent(decodeEntities(match[2]).replace(/\+/g, " "));
			} catch (e) {
				name = decodeEntities(match[2]);
			}
			if (!name || shelves.indexOf(name) !== -1) continue;
			shelves.push(name);
			counts[name] = parseInt(countMatch[1].replace(/,/g, ""), 10);
		}
		return { shelves: shelves, counts: counts };
	}

	/**
	 * Throw if Goodreads answered with its browser check (AWS WAF) instead of
	 * the page. That's an empty 202, which counts as a successful response.
	 *
	 * @param {Response} response
	 */
	function throwIfBlocked(response) {
		if (response.status !== 202 && !response.headers.get("x-amzn-waf-action")) return;
		var blockedErr = new Error("Goodreads is blocking requests (browser check)");
		blockedErr.stage = "goodreads_blocked";
		blockedErr.status = response.status;
		throw blockedErr;
	}

	/**
	 * Whether the newest-first and oldest-first requests meet in the middle,
	 * so that together they hold the whole shelf. The end of one has to be the
	 * end of the other in reverse: just sharing books isn't enough, since books
	 * imported together have equal dates and can come back in the same order
	 * both ways.
	 *
	 * @param {string[]} newest  Review IDs, newest first
	 * @param {string[]} oldest  Review IDs, oldest first
	 * @returns {boolean}
	 */
	function slicesMeet(newest, oldest) {
		var start = newest.indexOf(oldest[oldest.length - 1]);
		if (start === -1) return false;
		// The overlap has to be all they share (identical lists share more)
		var inOldest = new Set(oldest);
		if (newest.filter(function (id) { return inOldest.has(id); }).length !== newest.length - start) return false;
		for (var i = start; i < newest.length; i++) {
			if (newest[i] !== oldest[oldest.length - 1 - (i - start)]) return false;
		}
		return true;
	}

	function widgetURL(goodreadsID, shelf, sort, order) {
		// widget_id must vary: without it Goodreads serves a cached widget
		// that ignores the shelf, and it also names the HTML classes
		var widgetId = String(Date.now()) + String(Math.floor(Math.random() * 1e6));
		return "https://www.goodreads.com/review/custom_widget/" + encodeURIComponent(goodreadsID) + ".shelf" +
			"?shelf=" + encodeURIComponent(shelf) +
			"&num_books=" + WIDGET_BOOKS_PER_REQUEST +
			"&sort=" + sort + "&order=" + order +
			"&show_author=1&show_title=1&widget_id=" + widgetId;
	}

	/**
	 * Request one widget and check that it's readable.
	 *
	 * @returns {Promise<Object>}  See parseWidget. Rejects with a `stage` when
	 *   Goodreads blocks the request, won't share the shelf, or changed the
	 *   widget's format.
	 */
	async function fetchWidget(goodreadsID, shelf, sort, order) {
		var response;
		try {
			response = await fetchWithTimeout(widgetURL(goodreadsID, shelf, sort, order), {}, 20000);
			throwIfBlocked(response);
		} catch (err) {
			if (err.status === 403 || err.status === 429) err.stage = "goodreads_blocked";
			throw err;
		}
		var parsed = parseWidget(await response.text());
		if (parsed.notConfigured) {
			var privateErr = new Error("Goodreads won't share this profile's shelves (private or missing profile)");
			privateErr.stage = "goodreads_private";
			throw privateErr;
		}
		// Books listed but none readable, or not a widget at all: the widget
		// format changed
		if (!parsed.ok || (parsed.containers > 0 && parsed.books.length === 0)) {
			var formatErr = new Error(parsed.ok
				? "Goodreads shelf widget books have no readable title/author"
				: "Goodreads shelf widget response is not a widget");
			formatErr.name = "GoodreadsFeedFormatError";
			formatErr.stage = "goodreads_format";
			throw formatErr;
		}
		return parsed;
	}

	/**
	 * Read the books on one shelf.
	 *
	 * @param {string} goodreadsID
	 * @param {string} shelf
	 * @param {Object}  opts
	 * @param {number}  [opts.lastCount]  Book count when the profile page was
	 *                                    last open. May be out of date, so it
	 *                                    only decides how hard to keep looking.
	 * @param {number}  [opts.limit]     Stop after this many books (free tier)
	 * @param {function(): boolean} [opts.cancelled]  Return true to stop early
	 * @param {function(Object[]): void} [opts.onBooks]  Called with each batch
	 *                                    of books not seen before
	 * @returns {Promise<{books: Object[], requests: number, limited: boolean, interrupted: boolean}>}
	 *   limited: stopped at opts.limit; interrupted: requests kept failing or
	 *   were blocked partway, so some books may be missing
	 */
	async function fetchShelfBooks(goodreadsID, shelf, opts) {
		opts = opts || {};
		var limit = opts.limit || Infinity;
		var seen = new Set();
		var books = [];
		var requests = 0;
		var failed = 0;
		var stale = 0;
		var overLimit = false;
		var plan = WIDGET_SORTS.slice();

		function result(extra) {
			return Object.assign({ books: books, requests: requests, limited: false, interrupted: false }, extra);
		}

		function add(parsed) {
			var added = [];
			parsed.books.forEach(function (book) {
				if (seen.has(book.reviewId)) return;
				if (books.length >= limit) {
					overLimit = true;
					return;
				}
				seen.add(book.reviewId);
				var entry = { title: book.title, author: book.author };
				books.push(entry);
				added.push(entry);
			});
			stale = added.length === 0 ? stale + 1 : 0;
			if (added.length > 0 && opts.onBooks) opts.onBooks(added);
		}

		function idsOf(parsed) {
			return parsed.books.map(function (book) { return book.reviewId; });
		}

		function next() {
			requests++;
			var step = plan.length ? plan.shift() : ["random", "d"];
			return fetchWidget(goodreadsID, shelf, step[0], step[1]);
		}

		// Newest first. A partial page is the whole shelf.
		var newest = await next();
		add(newest);
		if (newest.containers < WIDGET_BOOKS_PER_REQUEST) return result();
		if (books.length >= limit) {
			return result({ limited: overLimit || !(opts.lastCount <= limit) });
		}

		// The rest, a few at a time: the other orders, then random order until
		// requests stop finding new books
		var first = true;
		while (requests < MAX_REQUESTS_PER_SHELF && !(opts.cancelled && opts.cancelled())) {
			var batch = [];
			while (batch.length < PARALLEL_REQUESTS) batch.push(next());
			var answers = await Promise.allSettled(batch);

			var stopped = false;
			answers.forEach(function (answer) {
				if (answer.status === "fulfilled") {
					add(answer.value);
					return;
				}
				failed++;
				if (answer.reason.stage || failed >= MAX_FAILED_REQUESTS) stopped = true;
			});
			// Keep what was already found
			if (stopped) return result({ interrupted: true });
			if (books.length >= limit) return result({ limited: true });

			// Shelves under 200 books are done after newest + oldest first
			if (first && answers[0].status === "fulfilled" && slicesMeet(idsOf(newest), idsOf(answers[0].value))) {
				return result();
			}
			first = false;

			var atCount = books.length >= opts.lastCount;
			if (stale >= (atCount ? STALE_REQUESTS_AT_COUNT : STALE_REQUESTS) && (atCount || !plan.length)) break;
		}
		return result();
	}

	return {
		WIDGET_BOOKS_PER_REQUEST: WIDGET_BOOKS_PER_REQUEST,
		decodeEntities: decodeEntities,
		extractWidgetHTML: extractWidgetHTML,
		parseWidget: parseWidget,
		parseProfileShelves: parseProfileShelves,
		slicesMeet: slicesMeet,
		fetchShelfBooks: fetchShelfBooks,
	};
})();

if (typeof module !== "undefined") module.exports = Goodreads;
