"use strict";

(() => {
  if (window !== window.top || window.__cpaWikipediaReaderRunning) return;
  window.__cpaWikipediaReaderRunning = true;

  const prefix = "__cpa-wiki-";
  const keys = [StorageKeys.WIKIPEDIA_ENABLED, StorageKeys.WIKIPEDIA_FEATURES, StorageKeys.WIKIPEDIA_APPEARANCE];
  let enabled = false;
  let features = WikipediaReader.mergeFeatures({});
  let appearance = WikipediaReader.normalizeAppearance({});
  let listeners = null;
  let appearanceStyle = null;
  let contents = null;
  let headingSignature = "";
  let contentsEntries = [];
  let currentContentsLink = null;
  let contentsFrame = 0;
  let revealContentsPosition = false;
  let reference = null;
  let referenceAnchor = null;
  let imageDialog = null;
  let imageOpener = null;
  let hideReferenceTimer = 0;
  let showReferenceTimer = 0;
  let pendingReferenceAnchor = null;
  let describedBy = null;
  let standardReferences = false;
  let modern = null;
  const omittedButtons = new Map();
  const nativeNotes = new Set();
  const THEME_CLASSES = ["skin-theme-clientpref-day", "skin-theme-clientpref-night", "skin-theme-clientpref-os"];
  let siteThemeClass = null;
  let appliedThemeClass = null;
  const SITE_THEME_ATTRIBUTE = "data-cpa-wiki-site-theme";
  const NOTHEME_ATTRIBUTE = "data-cpa-wiki-notheme";
  const keptImages = new Set();
  let imageSeen = new WeakSet();
  const REFERENCE_DELAY = 800;
  const DARK_THEMES = ["dark", "grey", "deep-ocean", "nature", "one-dark", "dracula", "nord", "monokai", "solarized-dark", "github-dark"];
  const FACTS_LIMIT = 520;
  const NATIVE_SETTINGS = [
    ["font", "skin-client-prefs-vector-feature-custom-font-size"],
    ["width", "skin-client-prefs-vector-feature-limited-width"],
    ["theme", "skin-client-prefs-skin-theme"],
  ];
  const appearanceAttributes = {
    theme: "data-cpa-wiki-theme", font: "data-cpa-wiki-font", headingFont: "data-cpa-wiki-heading-font",
    linkStyle: "data-cpa-wiki-links", articleStyle: "data-cpa-wiki-article-style",
  };
  const assignedIds = new Map();
  const WIDE_LAYOUT = "(min-width: 1000px)";
  const FLOATING_CONTENTS = "(min-width: 1400px)";
  const contentsOpenByDefault = () => matchMedia(modern ? WIDE_LAYOUT : FLOATING_CONTENTS).matches;

  const MOVED_ATTRIBUTE = "data-cpa-wiki-moved";
  const POSITION = "vuora-article-position:";
  let moveNumber = 0;
  function markPosition(node) {
    const anchor = document.createComment(POSITION + ++moveNumber);
    node.setAttribute(MOVED_ATTRIBUTE, String(moveNumber));
    node.before(anchor);
    return anchor;
  }

  const commentsIn = node => [...node.childNodes ?? []].flatMap(child => child.nodeType === 8 ? [child] : commentsIn(child));

  function numberLegacyMarks() {
    const comments = commentsIn(document.body);
    const elementsOf = name => [...document.querySelector("." + prefix + name)?.children ?? []]
      .filter(child => child.nodeType === 1 && child.tagName !== "SUMMARY" && !child.classList.contains(prefix + "rail"));
    const pair = (anchor, node, number) => {
      anchor.textContent = POSITION + number;
      node.setAttribute(MOVED_ATTRIBUTE, String(number));
    };
    const leads = comments.filter(comment => comment.textContent === "vuora-lead-image");
    const lead = elementsOf("lead");
    if (leads.length === 1 && lead.length === 1) pair(leads[0], lead[0], 8);
    let positions = comments.filter(comment => comment.textContent === "vuora-article-position");
    for (const [frame, inner, number] of [["facts", "facts-body", 6], ["display", "display", 7]]) {
      const anchor = document.querySelector("." + prefix + frame)?.nextSibling;
      if (!positions.includes(anchor)) continue;
      positions = positions.filter(comment => comment !== anchor);
      const nodes = elementsOf(inner);
      if (nodes.length === 1) pair(anchor, nodes[0], number);
    }
    const groups = ["topbar", "notices", "site-menu", "reading-grid", "footer"].map(elementsOf).filter(nodes => nodes.length);
    if (positions.length === groups.length && groups.every(nodes => nodes.length === 1)) groups.forEach(([node], index) => pair(positions[index], node, index + 1));
    for (const comment of comments) if (["vuora-article-position", "vuora-lead-image"].includes(comment.textContent)) comment.remove();
  }

  function positionComments() {
    const found = new Map();
    for (const comment of commentsIn(document.body)) {
      if (!comment.textContent.startsWith(POSITION)) continue;
      const number = comment.textContent.slice(POSITION.length);
      found.set(number, [...(found.get(number) ?? []), comment]);
    }
    return found;
  }

  function themeFromPage() {
    const script = [...document.querySelectorAll("script")].find(el => /^\s*\(function\(\)\{var className="/.test(el.textContent))?.textContent;
    const served = /var className="([^"]*)"/.exec(script ?? "")?.[1].split(" ") ?? [];
    const cookieName = /\(\?:\^\|; \)(\w+mwclientpreferences)=/.exec(script ?? "")?.[1];
    const cookie = cookieName && (document.cookie ?? "").split("; ").find(item => item.startsWith(cookieName + "="));
    const chosen = cookie ? cookie.slice(cookieName.length + 1).split(/%2C|,/i) : [];
    const theme = list => THEME_CLASSES.find(name => list.includes(name));
    return theme(served) && (theme(chosen) ?? theme(served));
  }

  function recoverSiteMarks() {
    const root = document.documentElement;
    const theme = root.getAttribute(SITE_THEME_ATTRIBUTE) ?? (root.classList.contains(prefix + "override-theme") ? themeFromPage() : null);
    const present = THEME_CLASSES.slice(0, 2).find(name => root.classList.contains(name));
    if (present && THEME_CLASSES.includes(theme) && theme !== present) {
      root.classList.remove(present);
      root.classList.add(theme);
    }
    root.removeAttribute(SITE_THEME_ATTRIBUTE);
    for (const style of [...document.querySelectorAll("style")]) {
      if (style.classList.contains(prefix + "appearance") || style.textContent.includes(":root." + prefix + "active {")) style.remove();
    }
    for (const el of document.querySelectorAll(`[${NOTHEME_ATTRIBUTE}]`)) {
      el.classList.remove("notheme");
      el.removeAttribute(NOTHEME_ATTRIBUTE);
    }
    for (const el of document.querySelectorAll("." + prefix + "flat")) {
      el.style.removeProperty(SURFACE_IMAGE);
      if (el.getAttribute("style") === "") el.removeAttribute("style");
    }
    for (const el of document.querySelectorAll(SURFACE_CLASSES.map(name => "." + name).join(", "))) el.classList.remove(...SURFACE_CLASSES);
    for (const heading of document.querySelectorAll(`h2[id^="${prefix}section-"], h3[id^="${prefix}section-"]`)) heading.removeAttribute("id");
    for (const anchor of document.querySelectorAll(`[aria-describedby*="${prefix}reference"]`)) {
      const rest = anchor.getAttribute("aria-describedby").split(" ").filter(id => id !== prefix + "reference").join(" ");
      if (rest) anchor.setAttribute("aria-describedby", rest);
      else anchor.removeAttribute("aria-describedby");
    }
  }

  function recoverPreviousLayout() {
    recoverSiteMarks();
    const classed = (...names) => [...document.querySelectorAll(names.map(name => "." + prefix + name).join(", "))];
    for (const node of classed("omitted", "native-note", "facts-more", "article-header", "toc", "reference", "image-dialog")) node.remove();
    for (const node of classed("shown")) node.classList.remove(prefix + "shown");
    const root = document.documentElement;
    root.classList.remove(...["active", "readable", "previews", "dark", "hide-appearance", "narrow", "measure", "modern", "contents",
      ...NATIVE_SETTINGS.map(([name]) => "override-" + name)].map(name => prefix + name));
    for (const attribute of Object.values(appearanceAttributes)) root.removeAttribute(attribute);
    const shell = document.querySelector("." + prefix + "shell");
    if (!shell) return;

    numberLegacyMarks();
    const comments = positionComments();
    const moved = [...document.querySelectorAll(`[${MOVED_ATTRIBUTE}]`)];
    const numberOf = node => node.getAttribute(MOVED_ATTRIBUTE);
    for (const number of [...new Set(moved.map(numberOf))].sort((a, b) => b - a)) {
      const nodes = moved.filter(node => numberOf(node) === number);
      const anchors = comments.get(number) ?? [];
      for (const node of nodes) {
        node.removeAttribute(MOVED_ATTRIBUTE);
        const holder = node.closest("." + prefix + "shell");
        if (!holder) continue;
        if (nodes.length === 1 && anchors.length === 1 && !node.contains(anchors[0])) anchors[0].replaceWith(node);
        else holder.before(node);
      }
    }
    for (const anchors of comments.values()) for (const anchor of anchors) anchor.remove();

    const containers = classed("lead", "display", "facts-body", "facts", "site-menu", "rail", "topbar", "notices", "reading-grid", "footer", "shell");
    for (const container of containers.reverse()) {
      for (const child of [...container.children]) if (child.tagName === "SUMMARY") child.remove();
      for (const child of [...container.childNodes]) container.before(child);
      container.remove();
    }
  }

  function moveInto(node, target) {
    if (!node?.parentNode || !target || target.contains(node)) return;
    const anchor = markPosition(node);
    modern.moves.push({ node, anchor, target, parent: anchor.parentNode });
    target.append(node);
  }

  function restoreLeadImage(state) {
    const lead = state?.lead;
    if (!lead) return;
    state.lead = null;
    lead.node.removeAttribute(MOVED_ATTRIBUTE);
    if (lead.anchor.isConnected && lead.holder.contains(lead.node)) lead.anchor.replaceWith(lead.node);
    else lead.anchor.remove();
    lead.holder.remove();
  }

  function syncLeadImage() {
    const state = modern;
    if (!state?.facts) return;
    if (matchMedia(WIDE_LAYOUT).matches || state.facts.open || appearance.articleStyle === "text") return restoreLeadImage(state);
    if (state.lead) return;
    const image = [...state.facts.querySelectorAll("a.mw-file-description img, a.image img")].find(img => Number(img.getAttribute("width")) >= 100);
    const node = image?.closest("a");
    if (!node) return;
    const holder = document.createElement("div"); holder.className = prefix + "lead";
    const anchor = markPosition(node);
    state.facts.before(holder);
    holder.append(node);
    state.lead = { node, holder, anchor };
  }

  function expandFacts(expanded) {
    const state = modern;
    if (!state?.more) return;
    state.facts.classList.toggle(prefix + "facts-expanded", expanded);
    if (!expanded) state.factsBody.scrollTop = 0;
    syncFactsClip();
  }

  function syncFactsClip() {
    const state = modern;
    if (!state?.more) return;
    const { facts, factsBody, more } = state;
    if (facts.open) facts.classList.toggle(prefix + "facts-long", factsBody.scrollHeight > FACTS_LIMIT + 120);
    const long = facts.classList.contains(prefix + "facts-long");
    const expanded = facts.classList.contains(prefix + "facts-expanded");
    if (more.hidden === long) more.hidden = !long;
    const label = msg(expanded ? "wikipediaShowLess" : "wikipediaShowAll");
    if (more.textContent !== label) more.textContent = label;
    more.setAttribute("aria-expanded", String(expanded));
  }

  function restoreModernLayout() {
    if (!modern) return;
    const state = modern;
    restoreLeadImage(state);
    removeOmitted();
    const focused = document.activeElement;
    const replacedPage = state.sourceRoot && !state.sourceRoot.isConnected && !!document.querySelector("body > .mw-page-container");
    modern = null;
    if (contents && state.shell.contains(contents)) document.body.append(contents);
    for (const { node: movedNode, anchor, target, parent } of state.moves.toReversed()) {
      movedNode.removeAttribute(MOVED_ATTRIBUTE);
      const current = [...target.childNodes].filter(node => !state.owned.has(node));
      if (target.isConnected && anchor.isConnected) anchor.replaceWith(...current);
      else {
        for (const node of current) {
          const replacement = node.id && [...document.querySelectorAll("#" + CSS.escape(node.id))].some(item => item !== node && !state.shell.contains(item));
          if (node.isConnected && state.shell.contains(node) && !anchor.isConnected && !replacement && !replacedPage) {
            (parent.isConnected ? parent : document.body).append(node);
          }
        }
        anchor.remove();
      }
    }
    state.factsObserver?.disconnect();
    cancelAnimationFrame(state.factsFrame);
    state.header?.remove();
    state.facts?.remove();
    state.display?.remove();
    state.shell.remove();
    document.documentElement.classList.remove(prefix + "modern");
    if (focused?.isConnected && focused !== document.body) focused.focus({ preventScroll: true });
  }

  function buildModernLayout() {
    let source = article();
    const supportedSkin = document.body.matches(".skin-vector-2022");
    if (modern && (!supportedSkin || !modern.shell.isConnected || modern.article !== source || !modern.contentAnchor?.isConnected)) restoreModernLayout();
    if (modern) return;
    source = article();
    const content = document.getElementById("content");
    if (!supportedSkin || !document.querySelector(".vector-header-container") || !document.querySelector(".vector-page-titlebar") || !document.querySelector(".vector-page-toolbar") || !source || !content?.contains(source) || !document.getElementById("firstHeading")) return;
    const focused = document.activeElement;
    const shell = document.createElement("div"); shell.className = prefix + "shell";
    const topbar = document.createElement("div"); topbar.className = prefix + "topbar";
    const notices = document.createElement("div"); notices.className = prefix + "notices";
    const grid = document.createElement("div"); grid.className = prefix + "reading-grid";
    const rail = document.createElement("aside"); rail.className = prefix + "rail";
    const footer = document.createElement("div"); footer.className = prefix + "footer";
    grid.append(rail); shell.append(topbar, notices, grid, footer);
    (content.closest(".mw-page-container-inner") ?? document.body).append(shell);
    modern = { shell, rail, grid, article: source, content, sourceRoot: content.closest(".mw-page-container"), moves: [], owned: new Set([shell, topbar, notices, grid, rail, footer]) };
    moveInto(document.querySelector(".vector-header-container") ?? document.querySelector("body > header"), topbar);
    moveInto(document.querySelector(".vector-sitenotice-container"), notices);
    const nativeMenu = document.querySelector(".vector-column-start");
    if (nativeMenu) {
      const menu = document.createElement("details"); menu.className = prefix + "site-menu";
      const summary = document.createElement("summary"); summary.textContent = msg("wikipediaSiteMenu");
      modern.owned.add(menu).add(summary);
      menu.append(summary); rail.append(menu); moveInto(nativeMenu, menu);
      modern.siteMenu = menu;
    }
    moveInto(content, grid);
    modern.contentAnchor = modern.moves.find(item => item.node === content)?.anchor;
    moveInto(document.getElementById("footer"), footer);

    const description = source.querySelector(".shortdescription")?.textContent.trim();
    if (description) {
      const header = document.createElement("header"); header.className = prefix + "article-header";
      const text = document.createElement("p"); text.className = prefix + "description";
      text.textContent = description; header.append(text);
      modern.owned.add(header).add(text);
      const titlebar = content.querySelector(":scope > .vector-page-titlebar");
      if (titlebar) titlebar.after(header); else content.prepend(header);
      modern.header = header;
    }
    const infobox = source.querySelector("table.infobox");
    if (infobox && !infobox.closest(".navbox, .metadata")) {
      const facts = document.createElement("details"); facts.className = prefix + "facts";
      const rows = [...infobox.tBodies].flatMap(body => [...body.rows]);
      if (rows.some(row => row.cells.length === 2 && row.cells[0].tagName === "TH") && rows.every(row =>
        row.cells.length <= 2 && [...row.cells].every(cell => cell.rowSpan === 1)
        && (row.cells.length === 1 || [...row.cells].every(cell => cell.colSpan === 1)))) facts.classList.add(prefix + "facts-compact");
      const summary = document.createElement("summary"); summary.textContent = msg("wikipediaArticleInfo"); facts.append(summary);
      const factsBody = document.createElement("div"); factsBody.className = prefix + "facts-body";
      const more = document.createElement("button"); more.type = "button"; more.className = prefix + "facts-more"; more.hidden = true;
      facts.append(factsBody, more);
      modern.owned.add(facts).add(summary).add(factsBody).add(more);
      infobox.before(facts);
      moveInto(infobox, factsBody);
      Object.assign(modern, { facts, factsBody, more });
      facts.open = matchMedia(WIDE_LAYOUT).matches;
      summary.addEventListener("click", () => { modern.factsTouched = true; });
      facts.addEventListener("toggle", () => { syncLeadImage(); syncFactsClip(); });
      more.addEventListener("click", () => expandFacts(!facts.classList.contains(prefix + "facts-expanded")));
      factsBody.addEventListener("scroll", () => { if (factsBody.scrollTop > 0) expandFacts(true); });
    }
    const appearanceNav = content.querySelector(".vector-column-end nav.vector-appearance-landmark");
    if (appearanceNav) {
      const display = document.createElement("details"); display.className = prefix + "display";
      const summary = document.createElement("summary"); summary.textContent = msg("wikipediaDisplaySettings");
      modern.owned.add(display).add(summary);
      display.append(summary);
      appearanceNav.before(display);
      moveInto(appearanceNav, display);
      modern.display = display;
    }
    document.documentElement.classList.add(prefix + "modern");
    if (modern.facts && typeof ResizeObserver === "function") {
      modern.factsObserver = new ResizeObserver(scheduleFactsOverflow);
      modern.factsObserver.observe(modern.facts);
      modern.factsObserver.observe(content);
    }
    if (focused?.isConnected && focused !== document.body) focused.focus({ preventScroll: true });
    revealHashTarget();
  }

  function syncFactsOverflow() {
    const state = modern;
    if (!state?.grid) return;
    syncFactsClip();
    let extra = 0;
    const facts = state.facts;
    if (facts?.isConnected && getComputedStyle(facts).position === "absolute") {
      const overflow = facts.getBoundingClientRect().bottom + parseFloat(getComputedStyle(facts).marginBottom || "0") - state.content.getBoundingClientRect().bottom;
      extra = Math.max(0, Math.ceil(overflow));
    }
    const value = extra + "px";
    if (state.factsOverflow !== value) { state.factsOverflow = value; state.grid.style.setProperty("--cpa-wiki-facts-overflow", value); }
  }

  function scheduleFactsOverflow() {
    const state = modern;
    if (!state || state.factsFrame) return;
    state.factsFrame = requestAnimationFrame(() => {
      state.factsFrame = 0;
      if (modern === state) syncFactsOverflow();
    });
  }

  function revealHashTarget() {
    let id;
    try { id = decodeURIComponent(location.hash.slice(1)); } catch { return; }
    const target = id && document.getElementById(id);
    if (!target || !modern?.shell.contains(target)) return;
    let opened = false;
    for (let parent = target.parentElement; parent; parent = parent.parentElement) {
      if (parent instanceof HTMLDetailsElement && !parent.open) { parent.open = true; opened = true; }
      if (parent === modern.factsBody && !modern.facts.classList.contains(prefix + "facts-expanded")) {
        if (modern.facts.classList.contains(prefix + "facts-long")) opened = true;
        expandFacts(true);
      }
    }
    if (opened) target.scrollIntoView({ block: "start" });
  }

  const msg = (key) => ScanRunner.safeMsg(key, "");
  const article = () => document.querySelector("#mw-content-text .mw-parser-output");
  function isArticle() {
    const query = new URL(location.href).searchParams;
    return document.body.classList.contains("ns-0") && document.body.classList.contains("action-view")
      && !document.body.classList.contains("mw-mainpage") && !query.has("diff") && !query.has("veaction")
      && (!query.has("action") || query.get("action") === "view") && !!article()
      && !document.querySelector(".ve-active, .ve-activated, #wpTextbox1");
  }

  function cancelPendingReference() {
    clearTimeout(showReferenceTimer);
    showReferenceTimer = 0;
    pendingReferenceAnchor = null;
  }

  function closeReference() {
    clearTimeout(hideReferenceTimer);
    hideReferenceTimer = 0;
    if (referenceAnchor) {
      if (describedBy === null) referenceAnchor.removeAttribute("aria-describedby");
      else referenceAnchor.setAttribute("aria-describedby", describedBy);
    }
    describedBy = null;
    reference?.remove();
    reference = null;
    referenceAnchor = null;
  }

  function standardReferenceShown() {
    const shown = !!document.querySelector(".mwe-popups-type-reference, .rt-tooltip .reference-text, .rt-tooltip .mw-reference-text");
    if (shown) standardReferences = true;
    return shown;
  }

  function closeImage() {
    if (!imageDialog) return;
    const opener = imageOpener;
    imageDialog.remove();
    imageDialog = null;
    imageOpener = null;
    if (opener?.isConnected) opener.focus({ preventScroll: true });
  }

  function removeContents() {
    cancelAnimationFrame(contentsFrame);
    contentsFrame = 0;
    revealContentsPosition = false;
    contentsEntries = [];
    currentContentsLink = null;
    contents?.remove();
    contents = null;
    headingSignature = "";
    document.documentElement.classList.remove(prefix + "contents");
    for (const [heading, id] of assignedIds) {
      if (heading.id === id) heading.removeAttribute("id");
    }
    assignedIds.clear();
  }

  function removeOmitted() {
    for (const [button, items] of omittedButtons) {
      button.remove();
      for (const item of items) item.classList.remove(prefix + "shown");
    }
    omittedButtons.clear();
  }

  const filled = new WeakSet();
  function hasContent(node) {
    if (filled.has(node)) return true;
    const found = node.matches("video, audio, a") || !!node.querySelector("img, video, audio") || !!node.textContent.trim();
    if (found) filled.add(node);
    return found;
  }

  function syncOmitted() {
    const style = appearance.articleStyle;
    const source = article();
    if (style === "full" || !source) return removeOmitted();
    const selector = style === "text"
      ? `table:not(.mw-collapsible), .navbox, .metadata, figure, .thumb, .gallery, video, audio, a.mw-file-description, a.image, .${prefix}facts`
      : "table:not(.mw-collapsible, .infobox), .navbox, .metadata";
    const runs = [];
    for (const parent of [source, ...source.querySelectorAll("section")]) {
      let run = null;
      for (const child of parent.children) {
        if (omittedButtons.has(child)) continue;
        if (child.matches(selector) && hasContent(child)) {
          if (!run) runs.push(run = []);
          run.push(child);
        } else if (!child.matches("style, link")) run = null;
      }
    }
    if (style === "text" && modern?.facts && !runs.some(run => run.includes(modern.facts))) runs.push([modern.facts]);
    const used = new Set();
    const dropped = new Set([...omittedButtons.values()].flat());
    for (const run of runs) {
      let button = run[0].previousElementSibling;
      if (!omittedButtons.has(button)) {
        const created = document.createElement("button");
        created.type = "button"; created.className = prefix + "omitted";
        created.setAttribute("aria-expanded", "false");
        created.addEventListener("click", () => {
          created.setAttribute("aria-expanded", String(created.getAttribute("aria-expanded") !== "true"));
          syncOmitted();
        });
        run[0].before(created);
        button = created;
      }
      omittedButtons.set(button, run);
      used.add(button);
      const open = button.getAttribute("aria-expanded") === "true";
      for (const item of run) {
        dropped.delete(item);
        item.classList.toggle(prefix + "shown", open);
      }
      const label = msg(open ? "wikipediaHideOmitted" : "wikipediaShowOmitted");
      if (button.textContent !== label) button.textContent = label;
    }
    for (const button of [...omittedButtons.keys()]) {
      if (used.has(button)) continue;
      button.remove();
      omittedButtons.delete(button);
    }
    for (const item of dropped) item.classList.remove(prefix + "shown");
  }

  function removeNativeNotes() {
    for (const note of nativeNotes) note.remove();
    nativeNotes.clear();
    for (const [name] of NATIVE_SETTINGS) document.documentElement.classList.remove(prefix + "override-" + name);
  }

  function syncNativeSettings() {
    const overridden = { font: true, width: features.readableLayout || features.narrowContent, theme: appearance.theme !== "original" };
    for (const [name, id] of NATIVE_SETTINGS) {
      document.documentElement.classList.toggle(prefix + "override-" + name, overridden[name]);
      const menu = document.getElementById(id);
      if (!menu || [...nativeNotes].some(note => note.parentElement === menu)) continue;
      const note = document.createElement("p"); note.className = prefix + "native-note";
      note.textContent = msg("wikipediaUsingVuora");
      menu.append(note);
      nativeNotes.add(note);
    }
  }

  function syncSiteTheme(dark) {
    const root = document.documentElement;
    const present = THEME_CLASSES.find(name => root.classList.contains(name));
    if (dark === null) {
      if (appliedThemeClass && siteThemeClass && present === appliedThemeClass && present !== siteThemeClass) {
        root.classList.remove(present);
        root.classList.add(siteThemeClass);
      }
      siteThemeClass = appliedThemeClass = null;
      root.removeAttribute(SITE_THEME_ATTRIBUTE);
      return;
    }
    if (!present) return;
    if (present !== appliedThemeClass) {
      siteThemeClass = present;
      root.setAttribute(SITE_THEME_ATTRIBUTE, present);
    }
    const wanted = THEME_CLASSES[dark ? 1 : 0];
    appliedThemeClass = wanted;
    if (present !== wanted) {
      root.classList.remove(present);
      root.classList.add(wanted);
    }
  }

  function imageSelectors() {
    const found = ['[style*="url("]'];
    const walk = (rules) => {
      for (const rule of rules) {
        if (rule.selectorText) {
          if (rule.style.backgroundImage.includes("url(")) found.push(rule.selectorText);
        } else if (rule.cssRules && (!rule.media || matchMedia(rule.media.mediaText).matches)) walk(rule.cssRules);
      }
    };
    for (const sheet of document.styleSheets) {
      try { walk(sheet.cssRules); } catch { }
    }
    return found;
  }

  function keepBackgroundImages(keep) {
    if (!keep) {
      for (const el of keptImages) {
        el.classList.remove("notheme");
        el.removeAttribute(NOTHEME_ATTRIBUTE);
      }
      keptImages.clear();
      imageSeen = new WeakSet();
      return;
    }
    if (!document.documentElement.classList.contains(THEME_CLASSES[1])) return;
    const fresh = [...document.querySelectorAll(SURFACE_ROOTS)]
      .flatMap(container => [container, ...container.querySelectorAll("*")])
      .filter(el => !imageSeen.has(el));
    if (!fresh.length) return;
    const styled = new Set(document.querySelectorAll(`:is(${imageSelectors().join(",")})`));
    const imageOf = el => getComputedStyle(el).backgroundImage ?? "";
    for (const el of fresh) {
      imageSeen.add(el);
      const own = styled.has(el);
      if (!own && !keptImages.has(el.parentElement)) continue;
      if (el.tagName === "A" || el.classList.contains("notheme")) continue;
      const image = imageOf(el);
      const has = image.includes("url(");
      if (own ? has : !has || image !== imageOf(el.parentElement)) continue;
      el.classList.add("notheme");
      el.setAttribute(NOTHEME_ATTRIBUTE, "");
      keptImages.add(el);
    }
  }

  function cleanup() {
    listeners?.abort();
    listeners = null;
    cancelPendingReference();
    closeReference();
    closeImage();
    removeContents();
    restoreModernLayout();
    removeOmitted();
    removeNativeNotes();
    resetSurfaces();
    syncSiteTheme(null);
    keepBackgroundImages(false);
    appearanceStyle?.remove();
    appearanceStyle = null;
    const root = document.documentElement;
    root.classList.remove(prefix + "active", prefix + "readable", prefix + "previews", prefix + "dark", prefix + "hide-appearance", prefix + "narrow", prefix + "measure");
    for (const attribute of Object.values(appearanceAttributes)) root.removeAttribute(attribute);
  }

  function imageCaption(source) {
    return source.closest("figure, .thumb")?.querySelector("figcaption, .thumbcaption")?.textContent?.trim() || source.alt;
  }

  function allowedImageSource(source) {
    try {
      const url = new URL(source.currentSrc || source.src);
      return url.protocol === "https:" && (["upload.wikimedia.org", "thumb.wikimedia.org"].includes(url.hostname) || url.hostname.endsWith(".wikipedia.org"));
    } catch { return false; }
  }

  const SURFACE_ROOTS = "#mw-content-text, #catlinks";
  const SURFACE_SKIP = "img, svg, canvas, video, audio, math, style, script, .mwe-math-element, .mw-highlight, .locmap, .legend-color, .mw-kartographer-map, .mwe-popups";
  const SURFACE_CLASSES = ["surface", "flat", "t-ink", "t-link", "t-dark", "t-light"].map(name => prefix + name);
  const SURFACE_IMAGE = "--cpa-wiki-bg";
  const IMAGE_LAYER = /url\("(?:\\.|[^"\\])*"\)|[\w-]+\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\)|none/g;
  let surfaceSeen = new WeakSet();
  let surfaceSkipped = new WeakSet();
  let surfaceBackgrounds = new WeakMap();
  let surfaceKey = "";
  const surfaceStyles = new Map();
  let surfaceRun = 0;
  const SURFACE_CHUNK = 1500;

  function resetSurfaces() {
    surfaceRun++;
    if (surfaceKey) {
      for (const el of document.querySelectorAll(SURFACE_CLASSES.map(name => "." + name).join(", "))) el.classList.remove(...SURFACE_CLASSES);
    }
    for (const [el, [before, after]] of surfaceStyles) {
      const untouched = el.getAttribute("style") === after;
      if (!untouched) el.style.removeProperty(SURFACE_IMAGE);
      else if (before !== null) el.setAttribute("style", before);
      if (before === null && (untouched || el.getAttribute("style") === "")) el.removeAttribute("style");
    }
    surfaceStyles.clear();
    surfaceKey = "";
    surfaceSeen = new WeakSet();
    surfaceSkipped = new WeakSet();
    surfaceBackgrounds = new WeakMap();
  }

  function parseColor(value) {
    const text = String(value).trim();
    if (text.startsWith("#")) {
      const hex = text.length === 4 ? [...text.slice(1)].map(c => c + c).join("") : text.slice(1);
      return [0, 2, 4].map(i => parseInt(hex.slice(i, i + 2), 16)).concat(1);
    }
    const match = /^(rgba?|color)\(([^)]+)\)$/.exec(text);
    if (!match) return null;
    const scale = match[1] === "color" ? 255 : 1;
    if (match[1] === "color" && !match[2].startsWith("srgb ")) return null;
    const [r, g, b, a = 1] = match[2].replace("srgb ", "").split(/[\s,/]+/).filter(Boolean).map(Number);
    return [r * scale, g * scale, b * scale, a];
  }

  function luminance([r, g, b]) {
    const linear = v => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
    return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
  }

  function contrast(a, b) {
    const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (high + 0.05) / (low + 0.05);
  }

  const distance = (a, b) => Math.max(...[0, 1, 2].map(i => Math.abs(a[i] - b[i])));
  const chroma = ([r, g, b]) => Math.max(r, g, b) - Math.min(r, g, b);
  const composite = (top, base) => [0, 1, 2].map(i => top[i] * top[3] + base[i] * (1 - top[3])).concat(1);

  function mismatched(color, theme) {
    const light = luminance(color);
    if (theme.dark) return light > 0.18;
    return light < 0.18 || (light > 0.7 && Math.min(...theme.panel.slice(0, 3)) < 245
      && distance(color, theme.panel) > 8 && distance(color, theme.soft) > 8);
  }

  function backgroundsOf(style) {
    const colors = [];
    const fill = parseColor(style.backgroundColor);
    if (fill && fill[3] > 0.3) colors.push(fill);
    let gradient = false;
    const image = style.backgroundImage;
    if (image && image.includes("gradient(")) {
      for (const [stop] of image.matchAll(/(rgba?\([^)]*\)|color\(srgb [^)]*\)|#[0-9a-f]{6})/gi)) {
        const color = parseColor(stop);
        if (color && color[3] > 0.3) { colors.push(color); gradient = true; }
      }
    }
    return { fill: fill && fill[3] > 0.3 ? fill : null, colors, gradient };
  }

  function backgroundOf(el, theme) {
    for (let node = el; node && node !== document.documentElement; node = node.parentElement) {
      const found = surfaceBackgrounds.get(node);
      if (found) return found;
    }
    return { color: theme.panel };
  }

  function findSurfaces(elements, theme) {
    const surfaces = [];
    for (const el of elements) {
      const style = getComputedStyle(el);
      const { fill, colors, gradient } = backgroundsOf(style);
      if (!colors.length) continue;
      const bad = colors.some(color => mismatched(color, theme));
      const semantic = !gradient && fill && chroma(fill) >= 40 && (el.matches("td, th") || style.display.startsWith("inline"));
      if (bad && !semantic && el.textContent.trim()) {
        surfaces.push([el, gradient ? style.backgroundImage.match(IMAGE_LAYER)?.map(layer => layer.includes("gradient(") && !layer.startsWith("url(") ? "none" : layer).join(", ") : null]);
        surfaceBackgrounds.set(el, { color: theme.soft });
      } else if (fill || gradient) {
        const under = backgroundOf(el.parentElement, theme).color;
        const [color] = colors.map(stop => composite(stop, under)).sort((a, b) => distance(b, under) - distance(a, under));
        surfaceBackgrounds.set(el, { color });
      }
    }
    return surfaces;
  }

  function applySurfaces(surfaces) {
    for (const [el, image] of surfaces) {
      el.classList.add(prefix + "surface");
      if (!image) continue;
      const before = el.getAttribute("style");
      el.style.setProperty(SURFACE_IMAGE, image);
      surfaceStyles.set(el, [before, el.getAttribute("style")]);
      el.classList.add(prefix + "flat");
    }
  }

  function findTexts(elements, theme) {
    const texts = [];
    for (const el of elements) {
      if (![...el.childNodes].some(node => node.nodeType === 3 && node.textContent.trim())) continue;
      const color = parseColor(getComputedStyle(el).color);
      if (!color) continue;
      const background = backgroundOf(el, theme);
      if (contrast(composite(color, background.color), background.color) >= 4.5) continue;
      const preferred = el.closest("a[href]") ? "t-link" : "t-ink";
      const themed = preferred === "t-link" ? theme.link : theme.ink;
      const black = [16, 20, 24], white = [255, 255, 255];
      texts.push([el, contrast(themed, background.color) >= 4.5 ? preferred
        : contrast(black, background.color) >= contrast(white, background.color) ? "t-dark" : "t-light"]);
    }
    return texts;
  }

  function applyTexts(texts) {
    for (const [el, name] of texts) el.classList.add(prefix + name);
  }

  async function readInChunks(elements, read, run) {
    const found = [];
    for (let start = 0; start < elements.length; start += SURFACE_CHUNK) {
      await (globalThis.scheduler?.yield ? globalThis.scheduler.yield() : new Promise(resolve => setTimeout(resolve)));
      if (run !== surfaceRun) return null;
      found.push(...read(elements.slice(start, start + SURFACE_CHUNK)));
    }
    return found;
  }

  async function paintSurfacesLater(elements, theme) {
    const run = surfaceRun;
    const surfaces = await readInChunks(elements, part => findSurfaces(part, theme), run);
    if (!surfaces) return;
    applySurfaces(surfaces);
    const texts = await readInChunks(elements, part => findTexts(part, theme), run);
    if (texts) applyTexts(texts);
  }

  function syncSurfaces(dark) {
    const root = document.documentElement;
    if (appearance.theme === "original") return resetSurfaces();
    const key = appearance.theme + "|" + dark + "|" + features.readableLayout;
    if (key !== surfaceKey) { resetSurfaces(); surfaceKey = key; }
    const rootStyle = getComputedStyle(root);
    const token = name => parseColor(rootStyle.getPropertyValue?.("--cpa-wiki-" + name) ?? "");
    const theme = { dark, panel: token("panel"), soft: token("soft"), ink: token("ink"), link: token("link") };
    if (!theme.panel || !theme.soft || !theme.ink || !theme.link) return;
    const fresh = [];
    for (const container of document.querySelectorAll(SURFACE_ROOTS)) {
      for (const el of [container, ...container.querySelectorAll("*")]) {
        if (surfaceSeen.has(el)) continue;
        surfaceSeen.add(el);
        if (el.matches(SURFACE_SKIP) || surfaceSkipped.has(el.parentElement)) surfaceSkipped.add(el);
        else fresh.push(el);
      }
    }
    if (!fresh.length) return;
    let near = fresh, rest = [];
    if (fresh.length > SURFACE_CHUNK) {
      const shown = new Set();
      for (const el of fresh) {
        const box = el.getBoundingClientRect();
        if (box.bottom <= 0 || box.top >= innerHeight) continue;
        for (let node = el; node && !shown.has(node); node = node.parentElement) shown.add(node);
      }
      near = fresh.filter(el => shown.has(el));
      rest = fresh.filter(el => !shown.has(el));
    }
    applySurfaces(findSurfaces(near, theme));
    applyTexts(findTexts(near, theme));
    if (rest.length) paintSurfacesLater(rest, theme);
  }

  function makeImageCanvas(source, maxEdge) {
    if (!source.complete || source.naturalWidth < 1 || source.naturalHeight < 1) return null;
    if (!allowedImageSource(source)) return null;
    const canvas = document.createElement("canvas");
    const scale = Math.min(1, maxEdge / Math.max(source.naturalWidth, source.naturalHeight));
    canvas.width = Math.round(source.naturalWidth * scale);
    canvas.height = Math.round(source.naturalHeight * scale);
    const context = canvas.getContext("2d");
    if (!context) return null;
    try { context.drawImage(source, 0, 0, canvas.width, canvas.height); } catch { return null; }
    canvas.setAttribute("role", "img");
    canvas.setAttribute("aria-label", source.alt || msg("wikipediaImage"));
    return canvas;
  }

  function scheduleContentsPosition(reveal = false) {
    if (reveal === true) revealContentsPosition = true;
    if (!contents || contentsFrame) return;
    contentsFrame = requestAnimationFrame(() => {
      contentsFrame = 0;
      const reveal = revealContentsPosition;
      revealContentsPosition = false;
      if (!contents?.isConnected) return;
      const line = Math.min(160, innerHeight * .2);
      let selected = null;
      for (let index = contentsEntries.length - 1; index >= 0; index--) {
        const { heading, link } = contentsEntries[index];
        if (heading.isConnected && heading.checkVisibility() && heading.getBoundingClientRect().top <= line) { selected = link; break; }
      }
      if (window.scrollY > 0 && window.scrollY + innerHeight >= document.documentElement.scrollHeight - 2) {
        selected = contentsEntries.findLast(({ heading }) => heading.isConnected && heading.checkVisibility())?.link ?? selected;
      }
      if (selected === currentContentsLink && !reveal) return;
      currentContentsLink?.removeAttribute("aria-current");
      currentContentsLink = selected;
      selected?.setAttribute("aria-current", "location");
      syncContentsChapters();
      if (!selected || !contents.open) return;
      const scroller = [contents.closest("." + prefix + "rail"), contents.querySelector("nav")].find(el => el && /auto|scroll/.test(getComputedStyle(el).overflowY) && el.scrollHeight > el.clientHeight);
      if (!scroller) return;
      const item = selected.getBoundingClientRect(), box = scroller.getBoundingClientRect();
      if (item.top < box.top + 8) scroller.scrollTop += item.top - box.top - 8;
      else if (item.bottom > box.bottom - 8) scroller.scrollTop += item.bottom - box.bottom + 8;
    });
  }

  function syncContentsChapters() {
    const open = new Set([currentContentsLink, document.activeElement]
      .map(link => contentsEntries.find(entry => entry.link === link)?.chapter).filter(chapter => chapter > 0));
    for (const { item, chapter, sub } of contentsEntries) {
      if (sub) item.classList.toggle(prefix + "toc-folded", chapter > 0 && !open.has(chapter));
    }
  }

  function syncContentsSummary() {
    const summary = contents?.firstElementChild;
    if (!summary) return;
    if (modern && contentsOpenByDefault()) summary.setAttribute("tabindex", "-1");
    else summary.removeAttribute("tabindex");
  }

  function dismissContents(restoreFocus) {
    if (!contents?.open || contentsOpenByDefault()) return false;
    contents.open = false;
    if (restoreFocus) contents.firstElementChild?.focus({ preventScroll: true });
    return true;
  }

  function buildContents() {
    const headings = [...article().querySelectorAll("h2, h3")].filter((el) => !el.closest("#toc, table, .navbox, .metadata"));
    for (const [heading, id] of assignedIds) {
      if (heading.isConnected) continue;
      if (heading.id === id) heading.removeAttribute("id");
      assignedIds.delete(heading);
    }
    const signature = headings.map((heading, index) => {
      const text = heading.querySelector(".mw-headline")?.textContent
        ?? [...heading.childNodes].filter((node) => !node.classList?.contains("mw-editsection")).map((node) => node.textContent).join("");
      let id = heading.id || heading.querySelector("[id]")?.id;
      if (!id) {
        id = prefix + "section-" + index;
        while (document.getElementById(id)) id += "-";
        heading.id = id;
        assignedIds.set(heading, id);
      }
      return { id, text: text.trim(), sub: heading.tagName === "H3" };
    });
    const nextSignature = JSON.stringify(signature);
    if (contents?.isConnected && nextSignature === headingSignature) {
      for (const [index, entry] of contentsEntries.entries()) entry.heading = headings[index];
      return;
    }
    const wasOpen = contents?.open ?? contentsOpenByDefault();
    contents?.remove();
    contentsEntries = [];
    currentContentsLink = null;
    headingSignature = nextSignature;
    if (!headings.length) {
      contents = null;
      document.documentElement.classList.remove(prefix + "contents");
      return;
    }
    contents = document.createElement("details");
    contents.className = prefix + "toc";
    contents.open = wasOpen;
    const summary = document.createElement("summary");
    summary.textContent = msg("wikipediaContents");
    const nav = document.createElement("nav");
    nav.setAttribute("aria-label", msg("wikipediaContents"));
    const list = document.createElement("ol");
    let chapter = 0;
    for (const [index, item] of signature.entries()) {
      const li = document.createElement("li");
      if (item.sub) li.className = prefix + "toc-sub";
      else chapter++;
      const link = document.createElement("a");
      link.href = "#" + encodeURIComponent(item.id);
      link.textContent = item.text;
      contentsEntries.push({ heading: headings[index], link, item: li, chapter, sub: item.sub });
      link.addEventListener("click", () => {
        if (!contentsOpenByDefault()) contents.open = false;
      }, { signal: listeners.signal });
      li.append(link);
      list.append(li);
    }
    nav.append(list);
    contents.append(summary, nav);
    summary.addEventListener("click", (event) => {
      if (modern && contentsOpenByDefault()) event.preventDefault();
    }, { signal: listeners.signal });
    nav.addEventListener("focusin", syncContentsChapters, { signal: listeners.signal });
    contents.addEventListener("toggle", () => scheduleContentsPosition(true), { signal: listeners.signal });
    document.body.append(contents);
    document.documentElement.classList.add(prefix + "contents");
    syncContentsChapters();
  }

  function positionReference() {
    if (!reference || !referenceAnchor?.isConnected) return closeReference();
    const rect = referenceAnchor.getBoundingClientRect();
    reference.style.left = Math.max(8, Math.min(rect.left, innerWidth - reference.offsetWidth - 8)) + "px";
    reference.style.top = Math.max(8, Math.min(rect.bottom + 8, innerHeight - reference.offsetHeight - 8)) + "px";
  }

  function referenceSource(anchor) {
    let url;
    try { url = new URL(anchor.href); } catch { return null; }
    if (url.origin !== location.origin || url.pathname !== location.pathname || url.search !== location.search || !url.hash) return null;
    let id;
    try { id = decodeURIComponent(url.hash.slice(1)); } catch { return null; }
    const target = document.getElementById(id);
    if (!target?.matches('li[id^="cite_note"], .reference-text, .mw-reference-text')) return null;
    const source = target.querySelector(".reference-text, .mw-reference-text") ?? target;
    return source.textContent.trim() ? source : null;
  }

  function appendReference(source, target) {
    let budget = 1800;
    const walk = (node, out) => {
      for (const child of node.childNodes) {
        if (budget <= 0) return;
        if (child.nodeType === 3) {
          const text = child.textContent.slice(0, budget);
          budget -= text.length;
          out.append(document.createTextNode(text));
        } else if (child.nodeType === 1 && !child.matches('style, script, link, .mw-cite-backlink, [style*="display:none"], [style*="display: none"]')) {
          let url = null;
          if (child.matches("a[href]")) { try { url = new URL(child.href, location.href); } catch { } }
          if (url && (url.protocol === "https:" || url.protocol === "http:")) {
            const link = document.createElement("a"); link.href = url.href;
            out.append(link);
            walk(child, link);
          } else walk(child, out);
        }
      }
    };
    walk(source, target);
  }

  function showReference(anchor) {
    if (anchor === referenceAnchor) { clearTimeout(hideReferenceTimer); return; }
    const source = referenceSource(anchor);
    if (!source) return;
    closeReference();
    referenceAnchor = anchor;
    reference = document.createElement("aside");
    reference.className = prefix + "reference";
    reference.id = prefix + "reference";
    reference.setAttribute("role", "note");
    reference.setAttribute("aria-label", msg("wikipediaReference"));
    appendReference(source, reference);
    describedBy = anchor.getAttribute("aria-describedby");
    anchor.setAttribute("aria-describedby", describedBy ? `${describedBy} ${reference.id}` : reference.id);
    reference.addEventListener("pointerenter", () => clearTimeout(hideReferenceTimer));
    reference.addEventListener("pointerleave", closeReference);
    reference.addEventListener("focusin", () => clearTimeout(hideReferenceTimer));
    document.body.append(reference);
    positionReference();
  }

  function onReferenceEnter(event) {
    if (!checkContext() || !features.linkPreview) return;
    const anchor = event.target.closest?.("#mw-content-text a[href]");
    if (!anchor) return;
    if (anchor === referenceAnchor) { clearTimeout(hideReferenceTimer); return; }
    const pointer = event.type === "pointerover";
    if (anchor === pendingReferenceAnchor || (pointer && standardReferences) || !referenceSource(anchor)) return;
    cancelPendingReference();
    pendingReferenceAnchor = anchor;
    showReferenceTimer = setTimeout(() => {
      cancelPendingReference();
      if (!standardReferenceShown() && anchor.isConnected) showReference(anchor);
    }, REFERENCE_DELAY);
  }

  function onReferenceLeave(event) {
    const link = event.target.closest?.("a");
    if (!link || (event.relatedTarget && link.contains(event.relatedTarget))) return;
    if (link === pendingReferenceAnchor) cancelPendingReference();
    if (!reference || link !== referenceAnchor || (event.relatedTarget && reference.contains(event.relatedTarget))) return;
    hideReferenceTimer = setTimeout(closeReference, 180);
  }

  function onImageClick(event) {
    if (!checkContext() || !features.imageViewer || event.defaultPrevented || event.button !== 0
      || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    const anchor = event.target.closest?.('#mw-content-text a.mw-file-description, #mw-content-text a.image');
    const source = anchor?.querySelector("img");
    if (!source || source.closest(".noviewer") || source.naturalWidth < 80 || source.naturalHeight < 50) return;
    if (openImage(source, anchor)) event.preventDefault();
  }

  function openImage(source, opener) {
    const image = makeImageCanvas(source, 4096);
    if (!image) return false;
    closeImage();
    imageOpener = opener;
    imageDialog = document.createElement("dialog");
    imageDialog.className = prefix + "image-dialog";
    imageDialog.setAttribute("aria-label", msg("wikipediaImage"));
    const close = document.createElement("button");
    close.type = "button";
    close.textContent = msg("wikipediaClose");
    close.addEventListener("click", closeImage);
    const caption = document.createElement("p");
    caption.textContent = imageCaption(source);
    imageDialog.append(close, image, caption);
    let filePage = null;
    try { filePage = new URL(opener.href, location.href); } catch { }
    if (filePage && (filePage.protocol === "https:" || filePage.protocol === "http:")) {
      const link = document.createElement("a");
      link.href = filePage.href;
      link.className = prefix + "file-page";
      link.textContent = msg("wikipediaFilePage");
      imageDialog.append(link);
    }
    imageDialog.addEventListener("cancel", (ev) => { ev.preventDefault(); closeImage(); });
    imageDialog.addEventListener("click", (ev) => { if (ev.target === imageDialog) closeImage(); });
    document.body.append(imageDialog);
    imageDialog.showModal();
    close.focus();
    return true;
  }

  function onLanguageFallback(event) {
    if (!document.body.classList.contains("mw-interlanguage-selector-disabled") || !event.target.closest?.("#p-lang-btn-sticky-header")) return;
    const checkbox = document.getElementById("p-lang-btn-checkbox");
    if (!checkbox || checkbox.disabled) return;
    event.preventDefault();
    event.stopPropagation();
    const menu = checkbox.closest("#p-lang-btn");
    const headerHeight = document.getElementById("vector-sticky-header")?.getBoundingClientRect().height || 0;
    window.scrollTo({ top: window.scrollY + menu.getBoundingClientRect().top - headerHeight - 16, behavior: "instant" });
    checkbox.focus({ preventScroll: true });
    if (!checkbox.checked) checkbox.click();
  }

  function checkContext() {
    if (!chrome.runtime?.id) { enabled = false; runner.stop(); cleanup(); return false; }
    const viewing = isArticle();
    if (!viewing) { cleanup(); return false; }
    return enabled;
  }

  function render() {
    if (!checkContext()) return;
    if (!listeners) {
      listeners = new AbortController();
      const signal = listeners.signal;
      window.addEventListener("click", onImageClick, { signal });
      document.addEventListener("click", onLanguageFallback, { capture: true, signal });
      document.addEventListener("click", (ev) => {
        if (contents && !contents.contains(ev.target)) dismissContents(false);
      }, { capture: true, signal });
      document.addEventListener("pointerover", onReferenceEnter, { signal });
      document.addEventListener("focusin", onReferenceEnter, { signal });
      document.addEventListener("pointerout", onReferenceLeave, { signal });
      document.addEventListener("focusout", onReferenceLeave, { signal });
      document.addEventListener("keydown", (ev) => {
        if (ev.key !== "Escape") return;
        cancelPendingReference();
        closeReference();
        if (dismissContents(true)) { ev.preventDefault(); return; }
        const checkbox = document.getElementById("p-lang-btn-checkbox");
        if (document.body.classList.contains("mw-interlanguage-selector-disabled") && checkbox?.checked) {
          checkbox.click();
          checkbox.focus({ preventScroll: true });
          ev.preventDefault();
        }
      }, { signal });
      window.addEventListener("scroll", () => { cancelPendingReference(); closeReference(); scheduleContentsPosition(); }, { passive: true, signal });
      window.addEventListener("resize", () => { positionReference(); scheduleContentsPosition(true); scheduleFactsOverflow(); }, { signal });
      window.addEventListener("hashchange", revealHashTarget, { signal });
      window.addEventListener("beforeprint", () => {
        if (modern?.facts) { modern.printFactsOpen ??= modern.facts.open; modern.facts.open = true; syncLeadImage(); }
      }, { signal });
      window.addEventListener("afterprint", () => {
        if (modern?.facts && typeof modern.printFactsOpen === "boolean") modern.facts.open = modern.printFactsOpen;
        delete modern?.printFactsOpen;
      }, { signal });
      for (const query of [WIDE_LAYOUT, FLOATING_CONTENTS]) {
        matchMedia(query).addEventListener("change", () => {
          if (contents && query === (modern ? WIDE_LAYOUT : FLOATING_CONTENTS)) contents.open = contentsOpenByDefault();
          if (modern?.facts && !modern.factsTouched && query === WIDE_LAYOUT && modern.printFactsOpen === undefined) modern.facts.open = matchMedia(WIDE_LAYOUT).matches;
          syncContentsSummary();
          syncLeadImage();
        }, { signal });
      }
      matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
        if (appearance.theme === "auto") runner.scheduleRender();
      }, { signal });
    }
    const root = document.documentElement;
    root.classList.add(prefix + "active");
    root.classList.toggle(prefix + "readable", features.readableLayout);
    root.classList.toggle(prefix + "previews", features.linkPreview);
    root.classList.toggle(prefix + "hide-appearance", features.hideAppearance);
    root.classList.toggle(prefix + "narrow", features.narrowContent);
    const dark = DARK_THEMES.includes(appearance.theme)
      || (appearance.theme === "auto" && matchMedia("(prefers-color-scheme: dark)").matches);
    root.classList.toggle(prefix + "dark", dark);
    syncSiteTheme(appearance.theme === "original" ? null : dark);
    keepBackgroundImages(appearance.theme !== "original" && dark);
    root.classList.toggle(prefix + "measure", appearance.contentWidth === WikipediaReader.DEFAULT_APPEARANCE.contentWidth);
    for (const [key, attribute] of Object.entries(appearanceAttributes)) root.setAttribute(attribute, appearance[key]);
    if (!appearanceStyle?.isConnected) {
      appearanceStyle = document.createElement("style");
      appearanceStyle.className = prefix + "appearance";
      document.head.append(appearanceStyle);
    }
    const font = WikipediaReader.FONTS.find(({ key }) => key === appearance.font);
    const headingFont = WikipediaReader.FONTS.find(({ key }) => key === appearance.headingFont);
    const selectedFonts = [...new Set([font, headingFont].filter(Boolean))];
    const faces = selectedFonts.flatMap(selected => [[400, selected.regular], [700, selected.bold]].map(([weight, file]) =>
      `@font-face { font-family: "${prefix}${selected.key}"; src: url("${chrome.runtime.getURL("src/fonts/wikipedia/" + file)}") format("woff2"); font-weight: ${weight}; font-display: swap; }`
    )).join("\n");
    const css = `${faces}\n:root.${prefix}active { --cpa-wiki-size: ${appearance.fontSize}px; --cpa-wiki-width: ${appearance.contentWidth}px; --cpa-wiki-line-height: ${appearance.lineHeight}; ${font ? `--cpa-wiki-font: "${prefix}${font.key}", system-ui, sans-serif;` : ""} ${headingFont ? `--cpa-wiki-heading-font: "${prefix}${headingFont.key}", system-ui, sans-serif;` : ""} }`;
    if (appearanceStyle.textContent !== css) appearanceStyle.textContent = css;
    if (features.readableLayout) buildModernLayout(); else restoreModernLayout();
    if (features.stickyContents) buildContents(); else removeContents();
    if (modern) {
      if (contents && contents.parentNode !== modern.rail) modern.rail.append(contents);
      const pinned = !!modern.rail.querySelector("#vector-main-menu-pinned-container > *");
      if (modern.siteMenu && (modern.menuPinned !== pinned || modern.hasContents !== !!contents)) modern.siteMenu.open = pinned || !contents;
      modern.menuPinned = pinned; modern.hasContents = !!contents;
    }
    if (!features.linkPreview) { cancelPendingReference(); closeReference(); }
    else if (standardReferenceShown()) closeReference();
    syncLeadImage();
    syncOmitted();
    syncNativeSettings();
    syncSurfaces(dark);
    syncContentsSummary();
    if (modern) { syncFactsOverflow(); scheduleFactsOverflow(); }
    scheduleContentsPosition();
    if (!features.imageViewer || appearance.articleStyle === "text") closeImage();
  }

  const runner = ScanRunner.create({
    render, cleanup,
    observeTarget: () => document.documentElement,
    observeOptions: { childList: true, subtree: true, attributes: true, attributeFilter: ["class"] },
  });
  recoverPreviousLayout();
  CleanerCore.subscribeStored({
    keys,
    applyAction: Actions.APPLY_WIKIPEDIA_CS,
    onStored(stored) {
      enabled = stored[StorageKeys.WIKIPEDIA_ENABLED] === true;
      features = WikipediaReader.mergeFeatures(stored[StorageKeys.WIKIPEDIA_FEATURES]);
      appearance = WikipediaReader.normalizeAppearance(stored[StorageKeys.WIKIPEDIA_APPEARANCE]);
      if (enabled) { runner.start(); runner.scheduleRender(); } else { runner.stop(); cleanup(); }
    },
  });
  window.addEventListener("popstate", () => { if (enabled) runner.scheduleRender(); });
  window.addEventListener("pagehide", (event) => { if (!event.persisted) runner.stop(); });
})();
