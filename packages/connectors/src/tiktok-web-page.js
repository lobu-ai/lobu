// Self-contained browser adapter. Serialized into the user's paired browser;
// keep every dependency inside this function, as in the WhatsApp page adapter.
export async function tiktokPage(command, args = {}) {
	const interrupt = (reason, message) => { throw Object.assign(new Error(message), { browser_interruption: reason }); };
	const visible = (e) => !!e && e.getClientRects().length > 0;
	const assertNoChallenge = () => {
		if (visible(document.querySelector("#captcha-verify-container-main-page"))) {
			interrupt("challenge_required", "TikTok verification required; complete the challenge in the connected browser");
		}
	};
	assertNoChallenge();
	const appData = () => document.querySelector("#__UNIVERSAL_DATA_FOR_REHYDRATION__");
	const scope = () => {
		const script = appData();
		return script ? JSON.parse(script.textContent).__DEFAULT_SCOPE__ || {} : {};
	};
	const identity = () => {
		const user = scope()["webapp.app-context"]?.user;
		return typeof user?.uid === "string" && /^[0-9]+$/.test(user.uid)
			? { accountId: user.uid, displayName: user.uniqueId } : null;
	};
	const wait = async (read) => {
		for (let i = 0; i < 40; i++) {
			assertNoChallenge();
			const value = read();
			if (value) return value;
			await new Promise(resolve => setTimeout(resolve, 250));
		}
		interrupt("loading_failure", "TikTok page did not expose the requested content");
	};
	if (command === "identity") {
		// TikTok sometimes serves an automatic browser check first. It has none of
		// the app's data, stalls in a hidden tab and replaces itself when it passes.
		// Report it at once, never as signed out, so the host can show the tab.
		try {
			return await wait(() => {
				if (document.readyState === "complete" && !appData()) interrupt("loading_failure", "TikTok did not finish loading");
				return identity();
			});
		} catch (error) {
			if (error.browser_interruption !== "loading_failure" || !appData()) throw error;
			return null;
		}
	}
	const owner = identity()?.accountId;
	if (!owner) interrupt("login_required", "TikTok sign-in is required");
	if (command === "read_failure") interrupt("loading_failure", "TikTok page did not finish loading the requested content");
	const assertTimeline = (path) => {
		if (location.origin !== "https://www.tiktok.com" || location.pathname !== path) throw new Error("TikTok timeline page changed");
		assertNoChallenge();
		if (!identity()) interrupt("login_required", "TikTok sign-in is required");
		if (identity().accountId !== owner) interrupt("account_mismatch", "TikTok account changed during the read");
	};
	const assertFollowing = () => assertTimeline("/following");
	if (["following_status", "following_wait", "for_you_status", "for_you_wait"].includes(command)) {
		const path = command.startsWith("following_") ? "/following" : "/";
		assertTimeline(path);
		document.querySelectorAll("video,audio").forEach(media => { media.muted = true; });
		if (command.endsWith("_wait")) {
			await new Promise(resolve => setTimeout(resolve, 250));
			assertTimeline(path);
		}
		return { ready: true };
	}
	const project = (item) => ({
		id: item.id, desc: item.desc, createTime: item.createTime,
		author: item.author && { id: item.author.id, uniqueId: item.author.uniqueId, nickname: item.author.nickname },
		video: item.video && { duration: item.video.duration, width: item.video.width, height: item.video.height },
		imagePost: item.imagePost && { images: item.imagePost.images?.map(() => ({})) },
		stats: item.stats && { diggCount: item.stats.diggCount, commentCount: item.stats.commentCount, playCount: item.stats.playCount, shareCount: item.stats.shareCount },
		digged: item.digged,
	});
	if (command === "following_posts") {
		assertFollowing();
		const url = new URL(args.url);
		if (url.origin !== location.origin || url.pathname !== "/api/following/item_list/" || url.username || url.password) throw new Error("Unexpected TikTok Following URL");
		if (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > 30 || !Array.isArray(args.seen_ids)) throw new Error("Invalid TikTok Following collection request");
		const seen = new Set(args.seen_ids);
		const items = new Map();
		const requested = new Set();
		let { cursor, level } = args;
		let hasMore = true;
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), 16000);
		try {
			for (let round = 0; round < 12 && seen.size < args.limit && hasMore; round++) {
				assertFollowing();
				if (typeof cursor !== "string" || !cursor || cursor.length > 256 || !Number.isSafeInteger(level) || level < 1) throw new Error("TikTok Following continuation is unavailable");
				const key = `${level}:${cursor}`;
				if (requested.has(key)) break;
				requested.add(key);
				// Native nine-item requests repeat the first page. Thirty-item
				// requests expose older pages; preserve the returned cursor's units
				// and level rather than guessing a timestamp or an offset.
				url.searchParams.set("count", "30");
				url.searchParams.set("pullType", "2");
				url.searchParams.set("cursor", cursor);
				url.searchParams.set("level", String(level));
				document.querySelectorAll("video,audio").forEach(media => { media.muted = true; });
				const response = await fetch(url.href, { credentials: "include", signal: controller.signal });
				if (response.status !== 200) throw new Error("TikTok Following continuation request failed");
				const json = await response.json();
				assertFollowing();
				if (json.status_code !== 0 || (json.statusCode !== undefined && json.statusCode !== 0) || !Array.isArray(json.itemList) || typeof json.hasMore !== "boolean") throw new Error("TikTok did not return a successful Following feed");
				for (const item of json.itemList) {
					seen.add(item.id);
					items.set(item.id, project(item));
				}
				({ cursor, level, hasMore } = json);
			}
		} finally { clearTimeout(timer); }
		assertFollowing();
		if (seen.size < args.limit && hasMore) throw new Error(`TikTok Following read incomplete: collected ${seen.size} of ${args.limit} requested posts; retry the read`);
		return { items: [...items.values()] };
	}
	if (command === "post_links") {
		// Hidden preload links appear before search results render. Their presence
		// satisfies wait_for_selector but cannot establish readable coverage.
		const links = await wait(() => {
			assertNoChallenge();
			const rendered = [...document.querySelectorAll('a[href*="/video/"],a[href*="/photo/"]')].filter(visible);
			return rendered.length ? rendered : null;
		});
		return { rows: links.map(a => ({
			url: a.href, text: a.querySelector("img")?.alt || a.innerText || "",
		})) };
	}
	const detail = args.source_item || await wait(() => scope()["webapp.video-detail"]?.itemInfo?.itemStruct);
	const target = new URL(args.url);
	if (!/^[A-Za-z0-9_.]{1,64}$/.test(detail.author?.uniqueId || "")) throw new Error("TikTok post author is invalid");
	const assertTarget = () => {
		if (location.origin !== target.origin || location.pathname !== target.pathname || detail.id !== target.pathname.split("/").pop()) {
			throw new Error("TikTok post changed; refusing to act on a different post");
		}
	};
	assertTarget();
	const card = await wait(() => {
		// The rendered card has no permalink. Its menu carries the source post
		// ID, which distinguishes posts even when a creator reuses a caption.
		const matches = [...document.querySelectorAll('[data-e2e="recommend-list-item-container"]')].filter(candidate =>
			visible(candidate) && candidate.querySelector('[data-e2e="more-menu-icon"]')?.getAttribute("data-more-menu-item-id") === detail.id
		);
		if (matches.length > 1) throw new Error("TikTok displayed post identity is ambiguous");
		return matches[0];
	});
	// A user-owned tab can change posts while the rendered card is loading.
	assertTarget();
	const author = card.querySelector(`a[href="/@${detail.author.uniqueId}"]`);
	const description = card.querySelector('[data-e2e="video-desc"]');
	const compact = text => String(text || "").replace(/\s+/g, "").trim();
	if (!author || (detail.desc && !compact(description?.textContent).includes(compact(detail.desc)))) {
		throw new Error("TikTok displayed post does not match the requested source record");
	}
	const likeButton = card.querySelector('[data-e2e="like-icon"]');
	const liked = () => {
		const value = likeButton?.getAttribute("aria-pressed");
		if (value !== "true" && value !== "false") throw new Error("TikTok like state is unavailable");
		return value === "true";
	};
	if (command === "detail") return { item: project(detail), liked: liked() };
	if (command === "mute") {
		card.querySelectorAll("video,audio").forEach(media => { media.muted = true; });
		return { muted: true };
	}
	if (command === "photo") {
		const count = detail.imagePost?.images?.length;
		const index = args.index;
		if (!Number.isInteger(index) || index < 0 || !count || index >= count) throw new Error("Photo index is outside this post");
		const carousel = card.querySelector(".swiper")?.swiper;
		if (typeof carousel?.slideToLoop !== "function" || typeof carousel?.autoplay?.stop !== "function") throw new Error("TikTok photo carousel is unavailable");
		carousel.autoplay.stop();
		carousel.slideToLoop(index, 0);
		await wait(() => carousel.realIndex === index && !carousel.animating);
		const slide = card.querySelector(".swiper-slide-active");
		const image = slide?.querySelector("img");
		await wait(() => image?.complete && image.naturalWidth > 0);
		assertTarget();
		slide.scrollIntoView({ block: "center", behavior: "instant" });
		return { photo_index: index, photo_count: count };
	}
	if (command === "set_like") {
		if (typeof args.liked !== "boolean") throw new Error("liked must be a boolean");
		const before = liked();
		if (before !== args.liked) {
			likeButton.click();
			await wait(() => liked() === args.liked);
		}
		assertTarget();
		return { liked: liked(), changed: before !== args.liked };
	}
	if (command === "frame") {
		const video = card.querySelector("video");
		if (!video) throw new Error("No playable video on this post");
		video.muted = true;
		await video.play();
		await wait(() => video.readyState >= 2 && Number.isFinite(video.duration) && video.duration > 0);
		assertTarget();
		video.pause();
		const seconds = args.seconds;
		if (!Number.isFinite(seconds) || seconds < 0 || seconds >= video.duration) throw new Error("Frame time is outside the video duration");
		video.currentTime = seconds;
		await wait(() => !video.seeking && Math.abs(video.currentTime - seconds) < 0.15 && video.readyState >= 2);
		assertTarget();
		video.scrollIntoView({ block: "center", behavior: "instant" });
		return { seconds: video.currentTime, duration_seconds: video.duration };
	}
	if (command === "open_comment") {
		const existing = [...document.querySelectorAll('[contenteditable="true"][role="textbox"]')].find(visible);
		if (!existing) {
			const button = card.querySelector('[data-e2e="comment-icon"]');
			if (!button) throw new Error("TikTok comment control is unavailable");
			button.click();
		}
		const editor = await wait(() => [...document.querySelectorAll('[contenteditable="true"][role="textbox"]')].find(visible));
		assertTarget();
		if (editor.textContent.trim()) throw new Error("The comment composer already contains text; preserving the user's draft");
		editor.scrollIntoView({ block: "center", behavior: "instant" });
		return { opened: true };
	}
	if (command === "comment_text") {
		const editors = [...document.querySelectorAll('[contenteditable="true"][role="textbox"]')].filter(visible);
		if (editors.length !== 1) throw new Error("TikTok comment composer is ambiguous");
		return { text: editors[0].innerText };
	}
	throw new Error("Unsupported TikTok page command");
}
