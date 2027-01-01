"use strict";

/** Amazon の配送明細を集計し、価格が未掲載の場合だけ現在の定期便価格で補完する。 */
(() => {
  if (window.__amazonDeliveryTotalRunning || window !== window.top) return;
  window.__amazonDeliveryTotalRunning = true;
  const C = AmazonDeliveryTotal;
  let enabled = false;
  let generation = 0;
  let pageUrl = location.href;
  let controller = new AbortController();
  let requests = new Map();
  let states = new WeakMap();
  let overviewSources = new WeakMap();
  let manageVersions = new Map();
  let running = 0;
  const waiting = [];
  let lifecycleTimer = 0;
  const runner = ScanRunner.create({
    render: renderAllTotals,
    cleanup,
    observeOptions: {
      childList: true, subtree: true, characterData: true,
      attributes: true, attributeFilter: ["aria-label", "href", "id"],
    },
  });

  CleanerCore.subscribeBoolean({
    masterKey: StorageKeys.AMAZON_DELIVERY_TOTAL_ENABLED,
    applyAction: Actions.APPLY_AMAZON_DELIVERY_TOTAL_CS,
    onUpdate(value) {
      if (!value) { enabled = false; runner.stop(); return; }
      if (enabled || runner.isOrphan()) return;
      enabled = true;
      pageUrl = location.href;
      lifecycleTimer = setInterval(() => {
        if (!contextAlive()) { enabled = false; runner.stop(); return; }
        if (pageUrl !== location.href) {
          resetRequests();
          removeAllTotals();
          pageUrl = location.href;
          runner.scheduleRender();
        }
      }, 500);
      runner.start();
    },
  });

  function contextAlive() {
    try { return Boolean(chrome.runtime?.id) && !runner.isOrphan(); } catch { return false; }
  }

  function current(token) {
    return enabled && token === generation && pageUrl === location.href && contextAlive();
  }

  function resetRequests() {
    generation++;
    controller.abort();
    controller = new AbortController();
    requests = new Map();
    states = new WeakMap();
    overviewSources = new WeakMap();
    manageVersions = new Map();
  }

  function cleanup() {
    enabled = false;
    clearInterval(lifecycleTimer);
    lifecycleTimer = 0;
    resetRequests();
    removeAllTotals();
  }

  function removeAllTotals() {
    document.querySelectorAll(`.${C.TOTAL_ROOT_CLASS}`).forEach((node) => node.remove());
  }

  /** 表示言語を指定した URL の接頭辞（`/-/en`・`/-/zh_CN`）。パスの前置きはこれだけを認める。 */
  const LANGUAGE_PREFIX = /^\/-\/[a-z]{2}(?:_[A-Z]{2})?(?=\/)/;
  const pathOf = (url) => url.pathname.replace(LANGUAGE_PREFIX, "");
  /** このページの接頭辞に合わせた URL を組み立てる。 */
  const languageUrl = (path) => new URL((new URL(location.href).pathname.match(LANGUAGE_PREFIX)?.[0] ?? "") + path, location.origin);

  function checkedUrl(raw, kind) {
    const url = new URL(raw, location.origin);
    if (url.origin !== location.origin || url.protocol !== "https:" || url.username || url.password || url.hash) throw new Error("URL");
    const path = pathOf(url);
    if (kind === "manage") {
      if (!/^\/auto-deliveries\/?$/.test(path)
        || !["shipId", "deliveryBundleId", "deliveryDate"].every((key) => url.searchParams.get(key))) throw new Error("Manage URL");
      if ([...url.searchParams.keys()].some((key) => !C.MANAGE_QUERY_KEYS.includes(key))) throw new Error("Manage parameters");
    } else if (kind === "subscription") {
      if (path !== "/auto-deliveries/ajax/subscription" || !url.searchParams.get("subscriptionId") || !url.searchParams.get("shipId")) throw new Error("Subscription URL");
    } else if (kind === "history") {
      const keys = ["clientName", "deliveryHistoryPageNumber", "subscriptionId", "isAjax"];
      if (path !== "/auto-deliveries/deliveryHistory"
        || url.searchParams.get("clientName") !== "ddp"
        || url.searchParams.get("deliveryHistoryPageNumber") !== "1"
        || url.searchParams.get("isAjax") !== "0"
        || !url.searchParams.get("subscriptionId")
        || [...url.searchParams.keys()].some((key) => !keys.includes(key))
        || keys.some((key) => url.searchParams.getAll(key).length !== 1)) throw new Error("History URL");
    } else if (kind === "order") {
      if (path !== "/gp/css/summary/edit.html/ref=rcxsubs_mys2_delivery"
        || !/^\d{3}-\d{7}-\d{7}$/.test(url.searchParams.get("orderID") ?? "")
        || [...url.searchParams.keys()].some((key) => key !== "orderID")
        || url.searchParams.getAll("orderID").length !== 1) throw new Error("Order URL");
    } else if (!/^\/dp\/[A-Z0-9]{10}(?:\/ref=[^/]*)?\/?$/.test(path)) throw new Error("Product URL");
    return url;
  }

  function acquire(signal) {
    return new Promise((resolve, reject) => {
      const entry = { start, cancel };
      function cancel() {
        const index = waiting.indexOf(entry);
        if (index >= 0) waiting.splice(index, 1);
        signal.removeEventListener("abort", cancel);
        reject(new Error("Aborted"));
      }
      function start() {
        signal.removeEventListener("abort", cancel);
        if (signal.aborted) { reject(new Error("Aborted")); return; }
        running++;
        resolve();
      }
      if (signal.aborted) { reject(new Error("Aborted")); return; }
      if (running < C.FETCH_CONCURRENCY) start();
      else { waiting.push(entry); signal.addEventListener("abort", cancel, { once: true }); }
    });
  }

  function readPage(raw, kind, asin = null) {
    const url = checkedUrl(raw, kind);
    const key = kind === "order" ? `${url.href}|${asin}` : url.href;
    if (requests.has(key)) return requests.get(key);
    const signal = controller.signal;
    const token = generation;
    const promise = (async () => {
      await acquire(signal);
      try {
        if (!current(token)) throw new Error("Stale");
        const response = await fetch(url.href, {
          method: "GET", credentials: "same-origin", redirect: "error",
          referrerPolicy: "no-referrer", cache: "no-store",
          signal: AbortSignal.any([signal, AbortSignal.timeout(C.FETCH_TIMEOUT_MS)]),
        });
        if (!response.ok || !current(token)) throw new Error("Response");
        const html = await response.text();
        if (!current(token)) throw new Error("Stale");
        const doc = new DOMParser().parseFromString(html, "text/html");
        return extractPage(doc, kind, asin);
      } finally {
        running--;
        while (waiting.length && running < C.FETCH_CONCURRENCY) waiting.shift().start();
      }
    })();
    requests.set(key, promise);
    return promise;
  }

  function money(raw) {
    const match = String(raw ?? "").normalize("NFKC").trim().match(/^[¥￥]?\s*(\d[\d,]*)(?:\.(\d{1,2}))?\s*(?:円)?$/);
    if (!match) return null;
    const value = Number(match[1].replaceAll(",", "") + (match[2] ? `.${match[2]}` : ""));
    return Number.isFinite(value) && value > 0 ? value : null;
  }

  function subscriptionId(tile) {
    const ids = new Set();
    let outerScope = null;
    for (let scope = tile, depth = 0; scope && depth <= 5; scope = scope.parentElement, depth++) {
      const count = scope.querySelectorAll(C.DELIVERY_ITEM_SELECTOR).length
        + (scope.matches(C.DELIVERY_ITEM_SELECTOR) ? 1 : 0);
      if (count !== 1 || scope.matches(C.DELIVERY_SECTION_SELECTOR)) break;
      outerScope = scope;
    }
    if (!outerScope) return null;
    const walker = document.createTreeWalker(outerScope, NodeFilter.SHOW_COMMENT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const match = node.data.match(/k-injected\s+k\+b64\s+([A-Za-z0-9+/=]+)/);
      if (!match) continue;
      try {
        const bytes = Uint8Array.from(atob(match[1]), (c) => c.charCodeAt(0));
        const id = JSON.parse(new TextDecoder().decode(bytes))?.["k-data"]?.subscriptionId;
        if (typeof id === "string" && id.length && id.length <= 512) ids.add(id);
      } catch { }
      if (ids.size > 1) return null;
    }
    return ids.size === 1 ? [...ids][0] : null;
  }

  function itemData(tile) {
    const priceNode = tile.querySelector(C.DELIVERY_PRICE_SELECTOR);
    const priceText = priceNode?.textContent?.trim()
      || priceNode?.querySelector("[aria-label]")?.getAttribute("aria-label") || "";
    const quantityText = tile.querySelector(C.DELIVERY_QUANTITY_SELECTOR)?.textContent ?? "";
    const quantityMatch = quantityText.normalize("NFKC").match(/(\d+)\s*(?:ユニット|個|units?\b)/i);
    const quantity = quantityMatch ? Number(quantityMatch[1]) : null;
    const savings = (tile.querySelector('[data-testid="product-savings"]')?.textContent ?? "").normalize("NFKC").match(/\d+(?:\.\d+)?/g);
    return {
      price: money(priceText), quantity,
      discount: savings?.length === 1 && Number(savings[0]) <= 100 ? Number(savings[0]) : null,
      id: subscriptionId(tile),
    };
  }

  function expectedCount(doc) {
    const text = doc.querySelector('[data-testid="delivery-item-count-desktop"]')?.textContent ?? "";
    const match = text.normalize("NFKC").match(/\d+/);
    return match ? Number(match[0]) : null;
  }

  function detailItemsByTile(doc) {
    return new Map([...doc.querySelectorAll(`${C.DELIVERY_SECTION_SELECTOR} ${C.DELIVERY_ITEM_SELECTOR}`)]
      .map((tile) => [tile, itemData(tile)]));
  }

  function extractPage(doc, kind, asin) {
    if (kind === "manage") return { items: [...detailItemsByTile(doc).values()], expected: expectedCount(doc) };
    if (kind === "history") {
      const link = doc.querySelector('#deliveryHistoryPopover table a[href]');
      if (!link) throw new Error("Missing history");
      return checkedUrl(link.getAttribute("href"), "order").href;
    }
    if (kind === "order") {
      const rows = [];
      for (const row of doc.querySelectorAll('[data-component="purchasedItemsRightGrid"]')) {
        const ids = new Set();
        for (const link of row.querySelectorAll('[data-component="itemTitle"] a[href]')) {
          try {
            const url = checkedUrl(link.getAttribute("href"), "product");
            ids.add(pathOf(url).match(/^\/dp\/([A-Z0-9]{10})/)[1]);
          } catch { }
        }
        if (!ids.has(asin)) continue;
        if (ids.size !== 1) throw new Error("Ambiguous ordered product");
        const nodes = [...row.querySelectorAll('[data-component="unitPrice"] .a-price .a-offscreen')];
        const prices = nodes.map((node) => money(node.textContent));
        if (!prices.length || prices.some((price) => price === null) || new Set(prices).size !== 1) throw new Error("Missing ordered price");
        rows.push(prices[0]);
      }
      if (rows.length !== 1) throw new Error("Ordered product mismatch");
      return rows[0];
    }
    if (kind === "subscription") {
      const products = new Map();
      for (const link of doc.querySelectorAll('a[href*="/dp/"]')) {
        try {
          const candidate = checkedUrl(link.getAttribute("href"), "product");
          const asin = pathOf(candidate).match(/^\/dp\/([A-Z0-9]{10})/)[1];
          products.set(asin, languageUrl(`/dp/${asin}`).href);
        } catch { }
      }
      if (products.size !== 1) throw new Error("Ambiguous product");
      const histories = new Set();
      for (const link of doc.querySelectorAll('a[href*="/auto-deliveries/deliveryHistory"]')) {
        try { histories.add(checkedUrl(link.getAttribute("href"), "history").href); } catch { }
      }
      const [productAsin, productUrl] = [...products][0];
      return { asin: productAsin, productUrl, historyUrl: histories.size === 1 ? [...histories][0] : null };
    }
    const baseDiscounts = [...doc.querySelectorAll('input[name="items[0.base][additionalParameters][recurringDelivery][discount]"]')]
      .map((node) => node.getAttribute("value")?.normalize("NFKC").trim())
      .filter((value) => /^\d+(?:\.\d+)?$/.test(value ?? ""))
      .map(Number);
    const tierDiscounts = [...doc.querySelectorAll(".sns-delivery-buybox-upsell-message")]
      .flatMap((node) => [...node.textContent.normalize("NFKC").matchAll(/(\d+(?:\.\d+)?)\s*%/g)])
      .map((match) => Number(match[1]));
    const blocks = [];
    for (const block of doc.querySelectorAll("[id='sns-base-price'],[id='sns-tiered-price']")) {
      const discounts = block.id === "sns-base-price" ? baseDiscounts : tierDiscounts;
      const prices = [];
      for (const value of block.querySelectorAll(".apex-pricetopay-value")) {
        const whole = value.querySelector(".a-price-whole")?.textContent?.replace(/[.．\s]/g, "");
        const fraction = value.querySelector(".a-price-fraction")?.textContent?.trim();
        const price = money(whole ? whole + (fraction ? `.${fraction}` : "") : value.querySelector(".a-offscreen")?.textContent);
        if (price !== null) prices.push(price);
      }
      blocks.push({ discounts, prices });
    }
    const ambiguousDiscount = new Set(baseDiscounts).size > 1 || new Set(tierDiscounts).size > 1;
    return { asin: doc.querySelector("#ASIN")?.getAttribute("value"), blocks, ambiguousDiscount };
  }

  async function referencePrice(item, manageUrl) {
    if (!item.id || item.discount === null) throw new Error("Missing identity");
    const manage = checkedUrl(manageUrl, "manage");
    const detailUrl = languageUrl("/auto-deliveries/ajax/subscription");
    detailUrl.search = new URLSearchParams({
      subscriptionId: item.id, shipId: manage.searchParams.get("shipId"),
      clientName: "ddp", ref_: "myd_hub_ddp", sourcePage: "ddp",
    }).toString();
    const { asin, productUrl, historyUrl } = await readPage(detailUrl.href, "subscription");
    const product = await readPage(productUrl, "product");
    if (product.asin !== asin) throw new Error("ASIN mismatch");
    if (product.ambiguousDiscount || product.blocks.some((block) => new Set(block.prices).size > 1)) throw new Error("Ambiguous current plan");
    const prices = new Set();
    for (const { discounts, prices: values } of product.blocks) {
      if (!discounts.length || discounts.some((value) => value !== item.discount)) continue;
      for (const value of values) prices.add(value);
    }
    if (prices.size > 1) throw new Error("Ambiguous price");
    if (prices.size === 1) return { price: [...prices][0], previous: false };
    if (!historyUrl || new URL(historyUrl).searchParams.get("subscriptionId") !== item.id) throw new Error("Missing price history");
    const orderUrl = await readPage(historyUrl, "history");
    const price = await readPage(orderUrl, "order", asin);
    return { price, previous: true };
  }

  async function totalItems(items, expected, manageUrl) {
    if (!items.length || expected === null || expected !== items.length) throw new Error("Incomplete delivery");
    if (items.some((item) => !Number.isSafeInteger(item.quantity) || item.quantity < 1)) throw new Error("Quantity");
    const values = await Promise.all(items.map(async (item) => {
      const result = item.price === null ? await referencePrice(item, manageUrl) : { price: item.price, previous: false };
      return { amount: result.price * item.quantity, previous: result.previous };
    }));
    const total = values.reduce((sum, value) => sum + value.amount, 0);
    if (!Number.isFinite(total) || total <= 0) throw new Error("Total");
    return {
      total, reference: items.some((item) => item.price === null),
      previous: values.some((value) => value.previous),
      previousCount: values.filter((value) => value.previous).length,
    };
  }

  function renderAsync(owner, target, signature, work) {
    let state = states.get(owner);
    if (!state || state.signature !== signature) {
      state = { signature, status: "loading" };
      states.set(owner, state);
      const token = generation;
      Promise.resolve().then(work).then((result) => {
        if (current(token) && states.get(owner) === state) Object.assign(state, result, { status: "ready" });
      }, () => {
        if (current(token) && states.get(owner) === state) state.status = "failed";
      }).finally(() => { if (current(token)) runner.scheduleRender(); });
    }
    showTotal(target, state);
  }

  function renderAllTotals() {
    if (!enabled || pageUrl !== location.href) return;
    for (const section of document.querySelectorAll(C.SECTION_SELECTOR)) {
      const target = section.querySelector(C.INSERT_TARGET_SELECTOR);
      if (target) showTotal(target, { status: "failed", retryable: false });
    }
    const overview = [];
    const priorKnownUrls = new Set(manageVersions.keys());
    const changedUrls = new Set();
    for (const card of document.querySelectorAll(C.OVERVIEW_CARD_SELECTOR)) {
      const urls = new Map();
      for (const link of card.querySelectorAll("a[href]")) {
        try {
          const url = checkedUrl(link.getAttribute("href"), "manage");
          if (url.searchParams.get("deliveryBundleId") === card.id) urls.set(url.href, url);
        } catch { }
      }
      if (urls.size !== 1) { showTotal(card, { status: "failed" }); continue; }
      const url = [...urls.keys()][0];
      const source = `${card.id}|${url}|${card.textContent.replace(card.querySelector(`.${C.TOTAL_ROOT_CLASS}`)?.textContent ?? "", "")}`;
      const previous = overviewSources.get(card);
      if ((previous !== undefined && previous !== source)
        || (previous === undefined && priorKnownUrls.has(url))) changedUrls.add(url);
      if (!manageVersions.has(url)) manageVersions.set(url, 0);
      overviewSources.set(card, source);
      overview.push({ card, url, source });
    }
    for (const url of changedUrls) {
      requests.delete(url);
      manageVersions.set(url, manageVersions.get(url) + 1);
    }
    for (const { card, url, source } of overview) {
      const signature = `${manageVersions.get(url) ?? 0}|${source}`;
      renderAsync(card, card, signature, async () => {
        const detail = await readPage(url, "manage");
        return totalItems(detail.items, detail.expected, url);
      });
    }
    const itemsByTile = detailItemsByTile(document);
    const items = [...itemsByTile.values()];
    const expected = expectedCount(document);
    const pageSignature = JSON.stringify([location.href, expected, items]);
    for (const section of document.querySelectorAll(C.DELIVERY_SECTION_SELECTOR)) {
      const target = section.querySelector(C.DELIVERY_TARGET_SELECTOR);
      if (!target) continue;
      const own = [...section.querySelectorAll(C.DELIVERY_ITEM_SELECTOR)].map((tile) => itemsByTile.get(tile));
      const complete = expected !== null && expected === items.length;
      const signature = `${pageSignature}|${JSON.stringify(own)}`;
      renderAsync(section, target, signature, () => {
        if (!complete) throw new Error("Incomplete delivery");
        return totalItems(own, own.length, location.href);
      });
    }
  }

  function showTotal(target, state) {
    const rootClass = C.TOTAL_ROOT_CLASS;
    let root = [...target.children].find((node) => node.classList.contains(rootClass));
    if (!root) {
      root = document.createElement("div");
      root.className = rootClass;
      root.setAttribute("role", "note");
      target.append(root);
    }
    const msg = (key, fallback, substitutions) => ScanRunner.safeMsg(key, fallback, substitutions);
    const ready = state.status === "ready";
    const failed = !ready && state.status !== "loading";
    const label = ready ? (state.previous ? msg("amazonTotalPreviousReference", "Estimated total (includes previous prices)")
      : state.reference ? msg("amazonTotalReference", "Estimated total (current prices)") : msg("amazonTotalText", "Total"))
      : state.status === "loading" ? msg("amazonTotalLoading", "Loading total…") : msg("amazonTotalUnavailable", "Could not retrieve the total");
    const notes = [];
    if (state.reference) notes.push(msg("amazonTotalReferenceNote", "The billed amount may change and coupons aren't included"));
    if (ready && state.previous && state.previousCount > 0) {
      notes.push(msg("amazonTotalPreviousCount", `${state.previousCount} item(s) use the previous price`, String(state.previousCount)));
    }
    if (failed && state.retryable !== false) notes.push(msg("amazonTotalUnavailableNote", "Reload the page to try again"));
    const description = notes.join(" / ");
    const status = ready ? "ready" : failed ? "failed" : "loading";
    const fingerprint = JSON.stringify([label, ready ? state.total : null, description, status, Boolean(ready && state.reference)]);
    if (root.dataset.value === fingerprint) return;
    root.dataset.value = fingerprint;
    root.setAttribute("data-status", status);
    if (ready && state.reference) root.setAttribute("data-estimate", "true"); else root.removeAttribute("data-estimate");
    if (status === "loading") root.setAttribute("aria-busy", "true"); else root.removeAttribute("aria-busy");
    root.replaceChildren();
    const inner = document.createElement("div");
    inner.className = `${rootClass}__inner`;
    const text = document.createElement("span");
    text.className = `${rootClass}__txt`;
    text.textContent = label;
    inner.append(text);
    if (ready) {
      const price = document.createElement("span");
      price.className = `${rootClass}__price`;
      price.textContent = `¥${state.total.toLocaleString("ja-JP", { maximumFractionDigits: 2 })}`;
      inner.append(price);
    }
    root.append(inner);
    if (description) {
      const note = document.createElement("div");
      note.className = `${rootClass}__note`;
      note.textContent = description;
      root.append(note);
    }
  }
})();
