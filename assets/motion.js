/* Quiet motion for the whole site. Runs only when the visitor hasn't asked for reduced motion and
   the browser has IntersectionObserver; otherwise nothing is hidden and nothing moves.
   - project pages: sections, tables, figures and photo grids ease in as they scroll into view
   - inline SVG diagrams draw their lines once, then hold still
   - home: timeline dots pulse once when reached, and the tools list chips fade in one after another */
(function () {
  var rm = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)");
  if (!("IntersectionObserver" in window) || (rm && rm.matches)) return;
  var root = document.documentElement;
  root.classList.add("mo");

  function once(els, cls, opts) {
    var io = new IntersectionObserver(function (es) {
      es.forEach(function (e) {
        if (!e.isIntersecting) return;
        e.target.classList.add(cls);
        io.unobserve(e.target);
      });
    }, opts || { rootMargin: "0px 0px -8% 0px", threshold: 0.12 });
    els.forEach(function (el) { io.observe(el); });
  }
  var $ = function (sel) { return [].slice.call(document.querySelectorAll(sel)); };

  /* project pages: ease blocks in (skip anything above the fold so the page never starts blank) */
  var article = document.querySelector(".article");
  if (article) {
    var blocks = $(".article > h2, .article > h3, .article > table, .article > figure, .article > .photo-grid, .article > .gallery, .article > .detail-list, .article > ul, .article > pre, .article > .stack");
    var fold = window.innerHeight;
    blocks = blocks.filter(function (el) { return el.getBoundingClientRect().top > fold * 0.9; });
    blocks.forEach(function (el) { el.classList.add("mo-rv"); });
    once(blocks, "mo-in");
  }

  /* SVG diagrams: draw strokes once */
  var svgs = $(".article figure svg");
  svgs.forEach(function (svg) {
    [].slice.call(svg.querySelectorAll("path, line, polyline, rect, circle, ellipse, polygon")).forEach(function (s) {
      var len = 0;
      try { len = s.getTotalLength ? s.getTotalLength() : 0; } catch (e) { len = 0; }
      if (!len || !isFinite(len)) return;
      s.style.strokeDasharray = len + " " + len;
      s.style.strokeDashoffset = len;
      s.classList.add("mo-draw");
    });
  });
  once(svgs, "mo-drawn", { threshold: 0.3 });

  /* home: timeline dots and tool chips */
  once($(".timeline .t-item"), "mo-ping", { threshold: 0.6 });
  once($(".tool-list"), "mo-chips", { threshold: 0.2 });
})();

/* ---------- interactivity on project pages (works with or without reduced motion) ---------- */
(function () {
  var article = document.querySelector(".article");
  if (!article) return;
  var $ = function (sel, r) { return [].slice.call((r || document).querySelectorAll(sel)); };
  var still = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  /* 1. floating section rail (wide screens): built from the page's h2s, highlights the current one */
  var heads = $(".article > h2");
  if (heads.length >= 4) {
    var rail = document.createElement("nav");
    rail.className = "sec-rail"; rail.setAttribute("aria-label", "On this page");
    var list = document.createElement("ol");
    heads.forEach(function (h, i) {
      if (!h.id) h.id = "s-" + (h.textContent || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "s" + i;
      var li = document.createElement("li"), a = document.createElement("a");
      a.href = "#" + h.id;
      a.textContent = (h.firstChild && h.firstChild.nodeType === 3 ? h.firstChild.textContent : h.textContent).replace(/[:·].*$/, "").trim();
      li.appendChild(a); list.appendChild(li);
    });
    rail.appendChild(list); document.body.appendChild(rail);
    var links = $("a", rail);
    if ("IntersectionObserver" in window) {
      var cur = null;
      var io = new IntersectionObserver(function (es) {
        es.forEach(function (e) { if (e.isIntersecting) cur = e.target.id; });
        links.forEach(function (a) { a.classList.toggle("on", a.getAttribute("href") === "#" + cur); });
      }, { rootMargin: "0px 0px -70% 0px", threshold: 0 });
      heads.forEach(function (h) { io.observe(h); });
    }
  }

  /* 2. click-to-zoom photos */
  var box = null;
  function closeBox() { if (box) { box.remove(); box = null; document.removeEventListener("keydown", onKey); } }
  function onKey(e) { if (e.key === "Escape") closeBox(); }
  $(".article a[href$='.jpg'], .article a[href$='.png'], .article a[href*='.jpg?'], .article a[href*='.png?']").forEach(function (a) {
    if (!a.querySelector("img")) return;
    a.addEventListener("click", function (ev) {
      if (ev.metaKey || ev.ctrlKey || ev.shiftKey) return;
      ev.preventDefault();
      var img = a.querySelector("img"), cap = a.querySelector("figcaption");
      box = document.createElement("div");
      box.className = "lb"; box.setAttribute("role", "dialog"); box.setAttribute("aria-label", "Photo");
      box.innerHTML = '<button class="lb-x" aria-label="Close">&times;</button><figure><img alt=""><figcaption></figcaption></figure>';
      box.querySelector("img").src = a.getAttribute("href");
      box.querySelector("img").alt = img.alt || "";
      box.querySelector("figcaption").textContent = cap ? cap.textContent : "";
      box.addEventListener("click", function (e) { if (e.target === box || e.target.classList.contains("lb-x")) closeBox(); });
      document.body.appendChild(box);
      document.addEventListener("keydown", onKey);
      box.querySelector(".lb-x").focus();
    });
  });

  /* 3. diagrams: hover a block to highlight it (groups marked .blk, else each rect + the text inside it) */
  $(".article figure svg").forEach(function (svg) {
    if (svg.querySelector(".blk")) return;
    var texts = $("text", svg);
    $("rect", svg).forEach(function (r) {
      var b; try { b = r.getBBox(); } catch (e) { return; }
      if (!b || b.width < 40 || b.height < 20) return;
      r.classList.add("blk-r");
      r.addEventListener("mouseenter", function () { r.classList.add("hot"); });
      r.addEventListener("mouseleave", function () { r.classList.remove("hot"); });
    });
  });

  /* 4. numbers in spec tables count up once when they scroll into view */
  if (still || !("IntersectionObserver" in window)) return;
  var nums = $(".article .kv strong").filter(function (el) {
    return /^\s*[\d.,]+\s*$/.test(el.textContent) && el.children.length === 0;
  });
  var cio = new IntersectionObserver(function (es) {
    es.forEach(function (e) {
      if (!e.isIntersecting) return;
      cio.unobserve(e.target);
      var el = e.target, txt = el.textContent.trim(), end = parseFloat(txt.replace(/,/g, ""));
      if (!isFinite(end)) return;
      var dec = (txt.split(".")[1] || "").length, comma = txt.indexOf(",") >= 0, t0 = null;
      function fmt(v) { var s = v.toFixed(dec); return comma ? Number(s).toLocaleString("en-US", { minimumFractionDigits: dec }) : s; }
      function step(t) {
        if (!t0) t0 = t;
        var p = Math.min(1, (t - t0) / 900), k = 1 - Math.pow(1 - p, 3);
        el.textContent = fmt(end * k);
        if (p < 1) requestAnimationFrame(step); else el.textContent = txt;
      }
      requestAnimationFrame(step);
    });
  }, { threshold: 0.6 });
  nums.forEach(function (n) { cio.observe(n); });
})();
