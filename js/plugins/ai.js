/**
 Copyright 2014 Gordon Williams (gw@pur3.co.uk)

 This Source Code is subject to the terms of the Mozilla Public
 License, v2.0. If a copy of the MPL was not distributed with this
 file, You can obtain one at http://mozilla.org/MPL/2.0/.

 ------------------------------------------------------------------
  AI Coding Plugin - provide an API for LLM/AIs, as well as WebMCP support
  (if enabled in browser)

  To enable WebMCP in Chrome:

  chrome://flags/#enable-webmcp-testing

  To enable on-device AI:

  Espruino.Config.set("AI_BETA", 1);
  chrome://flags/#prompt-api-tool-use

  TODO:

  * eval could return the value+console output separately if using the packet parsing code
  * Benchmark function
  * Screenshot function
 ------------------------------------------------------------------
**/
"use strict";
(function(){
  function log(msg, type = 'info') {
    if (msg.error) msg = msg.error.message;
    console.log("AI", msg);
    Espruino.Core.Terminal.addNotification(Espruino.Core.Utils.escapeHTML(msg).replaceAll("\n","<br/>"))
  }

  const DESCRIPTIONS = {
    devices : `Returns a Promise that resolves with an array of names of devices that can be connected
to without requiring any user input. If a Bluetooth or USB device has not been previously connected to
then it won't appear here and you'll have to prompt the user to connect manually.`,
    connect : `Connect to the device with the given name (in the list returned by \`devices\`). Returns
a promise that completes on success`,
    disconnect : `Disconnect from a currently connected device. Returns a promise, and always resolves even if
no device is connected`,
    info : `Return a Promise that resolves with an object containing useful information about the board,
such as what it is (\`device_id\`), what version software is on it  (\`version\`) and what JS modules it
provides (\`installed_modules\`), and what pins it has (\`pins\`). If no device is connected it'll reject
with an Error. \`url_for_more_information\` may also be set, which is a URL that contains specific information
regarding the connected device.`,
    eval : `Execute the given String as a JavaScript expression
on the REPL and return a Promise that resolves with the text that was written to the console while
it executed. Each line is echoed (prefixed with \`>\` or \`:\`) followed by any output, and the
value of each completed statement is shown as \`=value\`. Output is collected until the device has
been quiet for a short while, so long-running code may not have finished. The expression can change
state of the currently running program - for instance sending
\`function a() {}\` will be able to overwrite the function \`a\``,
    upload: `Upload the given JavaScript code to the device, replacing the code currently there. Depending on the
IDE's 'Save on Send' setting this is written to RAM or to flash memory. It returns a promise which
completes with what was written to the REPL after the code has been uploaded and executed, which may include the
Espruino welcome banner.`,
    display: `Display a message to the user in the IDE, in which you can use to explain what has been done and how to use the code that has been created. To ask a question use \`prompt\``,
    prompt: `Ask the user a question, and return the response`,
    search_docs: `Search the Espruino documentation (the API reference, tutorials, docs for hardware and modules,
board pages, examples and answers distilled from the community forum) and return a Promise that resolves with an array of results, each with an \`id\`,
\`type\`, \`title\`, \`url\` and a short \`snippet\`. Espruino is not Node.js or Arduino and its APIs differ, so use this
to find the right functions, modules and wiring before writing code rather than guessing. Pass a result's
\`id\` to \`get_doc\` to read the whole entry. Results with type \`faq\` are answers from the forum: useful for
problems, wiring and 'how do I...' questions, but they may be out of date, so check functions against the API reference.`,
    get_doc: `Return a Promise that resolves with the full text of an entry in the Espruino documentation. \`id\`
is an id from \`search_docs\` (eg. \`api:Graphics.drawString\`, \`class:Storage\`, \`page:BME280\` or one section of a page like
\`page:Graphics#Fonts\`) or simply a name such as \`setWatch\`, \`g.drawString\`, \`Storage\` or \`Puck.js\`. Long entries are
split into parts - the text says which \`offset\` to pass to get the next part.`
  };
  /* WebMCP: current spec uses document.modelContext, earlier drafts (and Chrome 146-149
  behind the flag) use navigator.modelContext */
  function getModelContext() {
    return document.modelContext || navigator.modelContext;
  }
  const NOT_CONNECTED_MESSAGE = "The IDE is not connected to a device. Instruct the user to connect a device.";

  /*------------- Documentation search

  Searches espruino_docs.json from the Espruino website, which contains the API reference, tutorials,
  device/module docs, board pages and examples. It is built from EspruinoDocs with:

    node bin/build_ai_index.js    # writes ../espruinowebsite/www/json/espruino_docs.json

  It also loads espruino_faq.json from the Espruino website if it can - questions and answers
  distilled from the forum by EspruinoAITools/forum/publish.js. These are added as 'faq'
  entries. If it can't be loaded, search quietly carries on with just the docs.

  The index is only downloaded and indexed the first time it's needed.
  Search is BM25 over individual API entries and page sections.
  */
  const INDEX_URL = "https://www.espruino.com/json/espruino_docs.json";
  const FAQ_URL = "https://www.espruino.com/json/espruino_faq.json";
  const FAQ_TIMEOUT = 20000; // ms - don't hold up docs search for long if the website is slow
  const FAQ_SCORE = 0.9; // FAQ scores are scaled by this (and their own weight) so the docs rank first
  const FAQ_DEFAULT_MAX = 3; // most FAQ results returned unless type includes 'faq'
  const QUESTION_WEIGHT = 2; // how much a match in a section's questions (made by EspruinoAITools/docs/questions.js) counts, vs its text
  const DEFAULT_MAX_LENGTH = 8000; // characters returned by getDoc before paging
  const STOPWORDS = new Set("a an and are as at be by can do does for from how i if in into is it of on or so that the then this to use using what when where which with you your".split(" "));

  let docsIndexPromise;
  let docsIndex; // { info, docs, byId, units, postings, avgLen }

  /* Turn text into search tokens. Identifiers are kept whole and also split on
  camelCase/underscores, so 'drawString' matches 'drawstring', 'draw' and 'string' */
  function tokenize(text, out) {
    out = out || [];
    function add(w) {
      if (w.length < 2 || STOPWORDS.has(w)) return;
      if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss")) w = w.slice(0, -1); // very simple plural stemming
      out.push(w);
    }
    text.replace(/[A-Za-z0-9_$]+/g, w => {
      add(w.toLowerCase());
      const parts = w.split(/_|(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/);
      if (parts.length > 1) parts.forEach(p => add(p.toLowerCase()));
      return "";
    });
    return out;
  }

  /* Split a page's markdown into sections at '---'/'===' underlined or '#' headings.
  Each section has its own `text`, and `full` - its text plus any sub-sections (eg. a
  'Software' heading followed straight away by 'Try 1', 'Try 2'...) */
  function splitSections(text) {
    const sections = [{ title: "", level: 0, lines: [] }];
    const lines = text.split("\n");
    let inCode = false;
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      if (l.startsWith("```")) inCode = !inCode;
      let heading, level;
      if (!inCode) {
        const atx = l.match(/^(#{1,6})\s+(.*)/);
        if (atx) { heading = atx[2]; level = atx[1].length; }
        else if (l.trim() && !l.startsWith("|") && /^(-{3,}|={3,})\s*$/.test(lines[i + 1] || "")) { heading = l; level = lines[i + 1][0] == "=" ? 1 : 2; i++; }
      }
      if (heading) sections.push({ title: heading.replace(/<[^>]+>/g, "").replace(/[#*`]/g, "").trim(), level, lines: [] });
      else sections[sections.length - 1].lines.push(l);
    }
    const out = sections.map(s => ({ title: s.title, level: s.level, text: s.lines.join("\n").trim() })).filter(s => s.title || s.text);
    out.forEach((s, i) => {
      const parts = [s.text];
      for (let j = i + 1; j < out.length && out[j].level > s.level; j++)
        parts.push("#".repeat(Math.min(out[j].level, 6)) + " " + out[j].title + "\n\n" + out[j].text);
      s.full = parts.filter(Boolean).join("\n\n");
    });
    return out;
  }

  function buildDocsIndex(data) {
    const docs = data.docs;
    const byId = new Map();
    const units = []; // searchable chunks: { doc, section, text, len }
    const postings = new Map(); // token -> [unitIndex, termFrequency, ...]
    const qPostings = new Map(); // the same, for the questions each unit answers
    let qTotal = 0, qUnits = 0;
    docs.forEach(doc => {
      byId.set(doc.id.toLowerCase(), doc);
      const sections = (doc.type == "api" || doc.type == "class" || doc.type == "faq") ? [{ title: "", text: doc.text }] : splitSections(doc.text);
      doc.sections = sections;
      sections.forEach(section => {
        if (!section.text) return; // just a heading - its sub-sections are indexed instead
        const tokens = [];
        // weight titles and keywords by repeating them
        for (let i = 0; i < 3; i++) tokenize(doc.title, tokens);
        for (let i = 0; i < 2; i++) tokenize(doc.keywords + " " + section.title, tokens);
        tokenize(section.text, tokens);
        const u = units.length;
        const unit = { doc, section, len: tokens.length };
        units.push(unit);
        addPostings(postings, u, tokens);
        // questions this section answers (only used for search). These are scored as a separate
        // field, as they'd be swamped by the text of a long section.
        const questions = doc.questions && doc.questions[section.title];
        if (questions) {
          const qTokens = tokenize(questions);
          unit.qLen = qTokens.length;
          qTotal += qTokens.length;
          qUnits++;
          addPostings(qPostings, u, qTokens);
        }
      });
    });
    const avgLen = units.reduce((a, u) => a + u.len, 0) / units.length;
    docsIndex = { info: { built: data.built, espruino_version: data.espruino_version, entries: docs.length, faq_built: data.faq_built }, docs, byId, units, postings, avgLen,
      qPostings, qAvgLen: qTotal / Math.max(qUnits, 1), qUnits };
    return docsIndex;
  }

  function addPostings(postings, u, tokens) {
    const tf = new Map();
    tokens.forEach(t => tf.set(t, (tf.get(t) || 0) + 1));
    tf.forEach((count, t) => {
      let p = postings.get(t);
      if (!p) postings.set(t, p = []);
      p.push(u, count);
    });
  }

  function fetchJSON(url, timeout) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open("GET", url, true);
      if (timeout) xhr.timeout = timeout;
      xhr.ontimeout = () => reject(new Error("Timed out loading " + url));
      xhr.onload = () => {
        if (xhr.status >= 400) return reject(new Error("Couldn't load " + url + " (HTTP " + xhr.status + ")"));
        try { resolve(JSON.parse(xhr.responseText)); } catch (e) { reject(e); }
      };
      xhr.onerror = () => reject(new Error("Couldn't load " + url));
      xhr.send();
    });
  }

  /* Turn a forum FAQ item into a doc */
  function faqToDoc(it) {
    const text = `Q: ${it.q}\n\n${it.a}` +
      (it.code ? "\n\n```\n" + it.code + "\n```" : "") +
      (it.boards ? `\n\nBoards: ${it.boards.join(", ")}` : "") +
      (it.firmware ? `\nFirmware: ${it.firmware}` : "") +
      `\n\nFrom the forum thread "${it.thread}" (${it.date}${it.answered_by == "gordon" ? ", answered by Espruino's creator" : ""}). ` +
      "This was summarised automatically and may be out of date - check functions against the API reference.";
    return { id: it.id, type: "faq", title: it.q, url: it.url, keywords: it.keywords || "", text, w: it.w || 1 };
  }

  /** Load the docs index (only fetched once). Returns a Promise */
  function loadDocs() {
    if (docsIndex) return Promise.resolve(docsIndex);
    if (!docsIndexPromise) docsIndexPromise = Promise.all([
      fetchJSON(INDEX_URL),
      // Optional - if it's missing or offline, just use the docs
      fetchJSON(FAQ_URL, FAQ_TIMEOUT).then(faq => faq && Array.isArray(faq.items) ? faq : undefined).catch(() => undefined)
    ]).then(([data, faq]) => {
      if (faq) {
        data.docs = data.docs.concat(faq.items.map(faqToDoc));
        data.faq_built = faq.built;
      }
      return buildDocsIndex(data);
    }).catch(e => { docsIndexPromise = undefined; throw e; });
    return docsIndexPromise;
  }

  function lastPart(name) {
    return name.toLowerCase().replace(/ (event|constructor)$/, "").replace(/\(.*$/, "").split(".").pop();
  }

  function makeSnippet(unit, terms) {
    const text = unit.section.text;
    if (unit.doc.type == "api") { // the call signature plus the first sentence of the description
      const call = (text.match(/^Call: (.*)$/m) || [])[1] || "";
      const desc = text.split(/\n\n/).find((p, i) => i > 0 && !/^(Parameters|Returns|Call):?/.test(p)) || "";
      return (call + "\n" + desc.split(/(?<=\.)\s/)[0]).trim().substr(0, 300);
    }
    if (unit.doc.type == "faq") { // the start of the answer
      const answer = text.split("\n\n")[1] || "";
      return answer.replace(/\s+/g, " ").substr(0, 240) + (answer.length > 240 ? "..." : "");
    }
    const lower = text.toLowerCase();
    let pos = -1;
    terms.forEach(t => { const p = lower.indexOf(t); if (p >= 0 && (pos < 0 || p < pos)) pos = p; });
    const start = Math.max(0, pos - 80);
    return ((start > 0 ? "..." : "") + text.substr(start, 240).replace(/\s+/g, " ").trim() + (start + 240 < text.length ? "..." : ""));
  }

  /** Search the docs. Options: { type : "api"|"tutorial"|"device"|"faq"|... (comma separated), limit : 8 }.
  Returns a Promise of [{ id, type, title, url, snippet }] - pass id to getDoc for the full text */
  function searchDocs(query, options) {
    options = options || {};
    return loadDocs().then(idx => {
      const limit = Math.min(Math.max(parseInt(options.limit) || 8, 1), 30);
      let types = options.type ? String(options.type).toLowerCase().split(/[\s,]+/).filter(Boolean) : undefined;
      if (types && types.includes("api")) types.push("class");
      if (types && types.includes("all")) types = undefined;
      const terms = [...new Set(tokenize(query))];
      const scores = new Map();
      const k1 = 1.2, b = 0.75;
      // BM25 over the text, then over the questions each unit answers
      [[idx.postings, idx.units.length, "len", idx.avgLen, 1], [idx.qPostings, idx.qUnits, "qLen", idx.qAvgLen, QUESTION_WEIGHT]].forEach(([postings, N, lenField, avgLen, weight]) => {
        terms.forEach(t => {
          const p = postings.get(t);
          if (!p) return;
          const df = p.length / 2;
          const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
          for (let i = 0; i < p.length; i += 2) {
            const u = idx.units[p[i]], tf = p[i + 1];
            const s = weight * idf * tf * (k1 + 1) / (tf + k1 * (1 - b + b * u[lenField] / avgLen));
            scores.set(p[i], (scores.get(p[i]) || 0) + (u.doc.type == "faq" ? s * FAQ_SCORE * u.doc.w : s));
          }
        });
      });
      // Boost exact name matches - eg. 'setWatch', 'g.drawString', 'Puck.js'
      const rawWords = query.split(/[\s,;]+/).map(w => w.replace(/^[^\w$]+|[^\w$]+$/g, "")).filter(Boolean);
      const words = rawWords.map(w => w.toLowerCase());
      // Words that look like code (g.drawString, getBattery, LED1) - or a single word - can match
      // the end of an API name. Otherwise 'read temperature' would find every .read function
      const codeWords = rawWords.filter(w => rawWords.length == 1 || /[.$_\d]|[a-z][A-Z]/.test(w)).map(w => w.toLowerCase());
      if (words.length <= 4) idx.units.forEach((u, i) => {
        if (u.section.title || u.doc.type == "faq") return;
        const name = u.doc.id.substr(u.doc.id.indexOf(":") + 1).toLowerCase().replace(/ (event|constructor)$/, "");
        if (codeWords.some(w => w == name) || words.some(w => u.doc.title.toLowerCase() == w)) scores.set(i, (scores.get(i) || 0) + 20);
        else if (u.doc.type == "api" && codeWords.some(w => lastPart(w) == lastPart(name))) scores.set(i, (scores.get(i) || 0) + 8);
      });
      const ranked = [...scores].sort((a, b) => b[1] - a[1]);
      const results = [], seen = new Map();
      const maxFaq = types && types.includes("faq") ? limit : FAQ_DEFAULT_MAX;
      let faqCount = 0;
      for (const [u, score] of ranked) {
        const unit = idx.units[u];
        if (types && !types.includes(unit.doc.type)) continue;
        if (unit.doc.type == "faq" && faqCount++ >= maxFaq) continue;
        const id = unit.doc.id + (unit.section.title ? "#" + unit.section.title : "");
        if (results.some(r => r.id == id)) continue; // a page with the same heading twice
        const n = seen.get(unit.doc) || 0; // at most 2 sections from any one page
        if (n >= 2) continue;
        seen.set(unit.doc, n + 1);
        results.push({
          id,
          type: unit.doc.type,
          title: unit.doc.title + (unit.section.title ? " > " + unit.section.title : ""),
          url: unit.doc.url,
          snippet: makeSnippet(unit, terms),
          score: Math.round(score * 10) / 10
        });
        if (results.length >= limit) break;
      }
      return results;
    });
  }

  /* Find a doc from an id or a loose name ('setWatch', 'g.drawString', 'Graphics', 'Puck.js', 'BME280') */
  function resolveDoc(idx, name) {
    const q = name.trim().replace(/\(.*\)$/, "").replace(/^require\(["']([^"']+)["']\)\./, "$1.");
    const lower = q.toLowerCase();
    const candidates = q.includes(":") ? [lower] : [];
    ["api:", "class:", "page:"].forEach(p => candidates.push(p + lower, p + lower + " event", p + lower + " constructor"));
    if (/^g\./i.test(q)) candidates.push("api:graphics." + lower.substr(2)); // 'g' is the usual Graphics instance
    for (const c of candidates) if (idx.byId.has(c)) return { doc: idx.byId.get(c) };
    const page = idx.docs.find(d => d.type != "api" && d.title.toLowerCase() == lower);
    if (page) return { doc: page };
    if (q.includes(".")) { // eg. 'myI2C.writeTo' -> the API entries called 'writeTo'
      const matches = idx.docs.filter(d => d.type == "api" && lastPart(d.id) == lastPart(q));
      if (matches.length) return { doc: matches[0], note: matches.length > 1 ? "Other matches: " + matches.slice(1).map(d => d.id).join(", ") : undefined };
    }
  }

  /** Get the full text of a doc. `id` is from search results (eg 'api:Graphics.drawString',
  'page:BME280', 'page:Graphics#Fonts') or a name like 'setWatch' or 'Puck.js'. Long text is
  split into parts - use options.offset to get the next one.
  Returns a Promise of a String */
  function getDoc(id, options) {
    options = options || {};
    return loadDocs().then(idx => {
      if (typeof id != "string" || !id.trim()) throw new Error("get_doc needs an id or name");
      let hash = "";
      let base = id;
      const h = id.indexOf("#");
      if (h > 0) { base = id.substr(0, h); hash = id.substr(h + 1).trim().toLowerCase(); }
      let found = resolveDoc(idx, base), note;
      if (!found) {
        return searchDocs(id, { limit: 5 }).then(results => {
          if (!results.length) return `Nothing found for ${JSON.stringify(id)}. Try search_docs with different words.`;
          return `No exact match for ${JSON.stringify(id)}. The closest matches are:\n` +
            results.map(r => `* ${r.id} - ${r.title}`).join("\n") + "\n\nCall get_doc with one of these ids.";
        });
      }
      const doc = found.doc;
      note = found.note;
      let text = doc.text, title = doc.title;
      if (hash) {
        const section = doc.sections.find(s => s.title.toLowerCase() == hash) || doc.sections.find(s => s.title.toLowerCase().includes(hash));
        if (section) { text = section.full || section.text; title += " > " + section.title; hash = section.title; }
        else note = `No section ${JSON.stringify(hash)} - showing the whole page. Sections: ` + doc.sections.map(s => s.title).filter(Boolean).join(", ");
      }
      const maxLength = Math.max(parseInt(options.maxLength) || DEFAULT_MAX_LENGTH, 500);
      const offset = Math.max(parseInt(options.offset) || 0, 0);
      let out = `# ${title}\nID: ${doc.id}${hash && !note ? "#" + hash : ""}\nURL: ${doc.url}\n` + (note ? note + "\n" : "") + "\n";
      if (offset >= text.length) return out + `[Offset ${offset} is past the end - the text is ${text.length} characters long]`;
      let part = text.substr(offset, maxLength);
      const end = offset + part.length;
      if (end < text.length) {
        const brk = part.lastIndexOf("\n\n");
        if (brk > maxLength / 2) part = part.substr(0, brk); // break between paragraphs
        out += (offset ? `[...continuing from offset ${offset}]\n\n` : "") + part +
          `\n\n[Truncated - ${text.length - offset - part.length} more characters. Call get_doc again with offset=${offset + part.length} to read more` +
          (doc.sections.length > 2 ? `, or request one section with id "${doc.id}#Section" where Section is one of: ${doc.sections.map(s => s.title).filter(Boolean).join(", ")}` : "") + "]";
      } else out += (offset ? `[...continuing from offset ${offset}]\n\n` : "") + part;
      return out;
    });
  }

  /** Generic API. Also useful for AIs like Claude that don't yet support WebMCP */
  Espruino.API = {
    help : () => `This is an API designed to allow easy access to Espruino devices.
This Web IDE does provide WebMCP (if enabled in the browser), but the methods
in Espruino.API can be used as well.

* \`Espruino.API.devices()\` ${DESCRIPTIONS.devices}
* \`Espruino.API.connect(device_name)\` ${DESCRIPTIONS.connect}
* \`Espruino.API.disconnect()\` ${DESCRIPTIONS.disconnect}
* \`Espruino.API.info()\` ${DESCRIPTIONS.info}
* \`Espruino.API.eval(javascript_string)\` ${DESCRIPTIONS.eval}
* \`Espruino.API.upload(javascript_string)\` ${DESCRIPTIONS.upload}
* \`Espruino.API.display(markdown)\` ${DESCRIPTIONS.display}
* \`Espruino.API.prompt(text)\` ${DESCRIPTIONS.prompt}
* \`Espruino.API.searchDocs(query, {type, limit})\` ${DESCRIPTIONS.search_docs} \`type\` (optional) limits
results to \`api\`, \`tutorial\`, \`device\`, \`module\`, \`board\`, \`info\`, \`example\` or \`faq\` (forum answers -
otherwise at most ${FAQ_DEFAULT_MAX} are returned).
* \`Espruino.API.getDoc(id, {offset})\` ${DESCRIPTIONS.get_doc}
`,
    devices : () => new Promise(resolve => {
      Espruino.Core.Serial.getPorts(devices => {
        resolve(devices.filter(d=>!d.promptsUser).map(d=>d.path))
      }, {flatten:true})
    }),
    connect : device_name => new Promise((resolve,reject) => {
      if ((typeof device_name) != "string")
        return reject(new Error("`connect` must be called with a String"));
      if (Espruino.Core.Serial.isConnected())
        return reject(new Error("Already connected"));
      log(`Connecting to ${device_name}`, 'cmd');
      let settled = false;
      const timeout = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error("Connection timed out"));
      }, 30000);
      Espruino.Core.Serial.open(device_name, connection => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (connection!==undefined && connection.error===undefined) { // connected
          resolve("Connected!");
        } else { // failed
          reject(new Error("Connection failed"));
        }
      }, () => {
        // disconnected
        if (!settled) {
          settled = true;
          clearTimeout(timeout);
          reject(new Error("Disconnected"));
        } else {
          log("Device disconnected");
        }
      })
    }),
    disconnect : () => new Promise(resolve => {
      if (!Espruino.Core.Serial.isConnected())
        return resolve(new Error("Already disconnected"));
      log(`Disconnecting from device`, 'cmd');
      Espruino.Core.Serial.close();
      // wait for the connection to actually close (max 2s)
      const start = Date.now();
      const poll = setInterval(() => {
        if (!Espruino.Core.Serial.isConnected() || Date.now()-start > 2000) {
          clearInterval(poll);
          resolve("Disconnected");
        }
      }, 100);
    }),
    info : () => {
      if (!Espruino.Core.Serial.isConnected())
        return Promise.reject(new Error(NOT_CONNECTED_MESSAGE));
      var d = Espruino.Core.Env.getData();
      var inf = {
        device_id : d.BOARD,
        version : d.VERSION,
        installed_modules : d.MODULES,
        microcontroller : d.chip.part,
        pins : d.pins.map(p=>p.name).join(",")
      };
      if (d.info && d.info.name)
        inf.device_name = d.info.name;
      if (d.info && d.info.link && d.info.link.length>0)
        inf.url_for_more_information = d.info.link[0];
      return Promise.resolve(inf);
    },
    eval : js => {
      if ((typeof js) != "string")
        return Promise.reject(new Error("`eval` must be called with a String"));
      if (!Espruino.Core.Serial.isConnected())
        return Promise.reject(new Error(NOT_CONNECTED_MESSAGE));
      log(`Evaluating:\n${js}`, 'cmd');
      return new Promise(resolve => {
        let outputText = "";
        function onLine(l) {
          outputText += l + "\n";
        }
        Espruino.Core.Serial.connection.on("line",onLine);
        let code = Espruino.Core.CodeWriter.reformatCodeForREPL(js, {noEchoOff : true})+"\n";
        if (code.startsWith("\x10")) code = code.substring(1);
        Espruino.Core.Serial.write(code, false, function() {
          setTimeout(function() {
            Espruino.Core.Serial.connection.removeListener("line", onLine);
            //if (outputText.startsWith(">\x1B[?7l")) outputText = outputText.substring(6); // remove control characters from the start
            resolve(outputText);
          }, 1000);
        });
      });
    },
    upload : js => {
      if ((typeof js) != "string")
        return Promise.reject(new Error("`upload` must be called with a String"));
      if (!Espruino.Core.Serial.isConnected())
        return Promise.reject(new Error(NOT_CONNECTED_MESSAGE));
      log(`Uploading:\n${js}`, 'cmd');
      return new Promise(resolve => {
        let outputText = "";
	let endTime = Date.now() + 10000; // Max time to wait - 10s
	let completeTimeout;
        function onLine(l) {
          outputText += l + "\n";
          if (completeTimeout && (Date.now()<endTime)) {
            clearTimeout(completeTimeout);
            completeTimeout = setTimeout(onComplete, 500);
          }
        }
        function onComplete() {
          Espruino.Core.Serial.connection.removeListener("line", onLine);
          if (outputText.startsWith(">\x1B[?7l"))
            outputText = outputText.substring(6); // remove control characters from the start
          resolve(outputText);
        }
        Espruino.Core.Serial.connection.on("line",onLine);
        Espruino.Core.CodeWriter.writeToEspruino(js, function() {
          setTimeout(onComplete, 1000);
        });
      });
    },
    display : markdown => {
      if ((typeof markdown) != "string")
        return Promise.reject(new Error("`display` must be called with a String"));
      console.log("AI display", markdown);
      // markdownToHTML output is HTML, so don't pass it through log() which escapes it
      Espruino.Core.Terminal.addNotification(Espruino.Core.HTML.markdownToHTML(markdown));
      return Promise.resolve("Message displayed");
    },
    prompt : text => {
      if ((typeof text) != "string")
        return Promise.reject(new Error("`prompt` must be called with a String"));
      console.log("AI prompt", text);
      Espruino.Core.Terminal.addNotification(Espruino.Core.HTML.markdownToHTML(text));
      return Espruino.Core.Terminal.showPrompt("AI>"); // Espruino.Core.Utils.wordWrap("AI> "+text.trim(), 60)
    },
    searchDocs : (query, options) => {
      if ((typeof query) != "string")
        return Promise.reject(new Error("`searchDocs` must be called with a String"));
      return searchDocs(query, options);
    },
    getDoc : (id, options) => {
      if ((typeof id) != "string")
        return Promise.reject(new Error("`getDoc` must be called with a String"));
      return getDoc(id, options);
    }
  };
  /*-------------*/

  let toolsController;

  function init() {
    // Adding MCP tools
    const modelContext = getModelContext();
    if (!modelContext) {
      console.log("No modelContext - WebMCP AI extensions not loaded, but `Espruino.API` can still be used by AI");
    } else {
      modelContext.registerTool({
        name: 'devices',
        description: DESCRIPTIONS.devices,
        inputSchema: {
          type: 'object',
          properties: { }
        },
        outputSchema: {
          type: "array",
          items: { type: "string" },
          description: "an array of device names",
        },
        annotations: {
          readOnlyHint: true,
          consequentialHint: false
        },
        execute: async () => Espruino.API.devices(),
      });
      modelContext.registerTool({
        name: 'connect',
        description: DESCRIPTIONS.connect,
        inputSchema: {
          type: 'object',
          properties: {
            device_name: { type: 'string', description: "The name of a device to connect to, as returned by `devices`" }
          },
          required: ['device_name'],
        },
        annotations: {
          readOnlyHint: false,
          consequentialHint: false
        },
        execute: async ({device_name}) => Espruino.API.connect(device_name),
      });
      modelContext.registerTool({
        name: 'disconnect',
        description: DESCRIPTIONS.disconnect,
        inputSchema: {
          type: 'object',
          properties: {},
        },
        annotations: {
          readOnlyHint: false,
          consequentialHint: false
        },
        execute: async () => Espruino.API.disconnect(),
      });
      modelContext.registerTool({
        name: 'info',
        description: DESCRIPTIONS.info,
        inputSchema: {
          type: 'object',
          properties: { }
        },
        outputSchema: {
          type: "object",
          //description: "...",
        },
        annotations: {
          readOnlyHint: true,
          consequentialHint: false
        },
        execute: async () => Espruino.API.info(),
      });
      modelContext.registerTool({
        name: 'eval',
        description: DESCRIPTIONS.eval,
        inputSchema: {
          type: 'object',
          properties: {
            js: { type: 'string', description: "A valid Espruino JavaScript expression to execute" }
          },
          required: ['js'],
        },
        outputSchema: {
          type: "string",
          description: "The device's response to executing the expression supplied. This may be '=' followed by the result, or it may be something like an error message",
        },
        annotations: {
          readOnlyHint: false,
          consequentialHint: true,
          untrustedContentHint: true // output comes from code running on the device
        },
        execute: async ({ js }) => await Espruino.API.eval(js)
      });
      modelContext.registerTool({
        name: 'upload',
        description: DESCRIPTIONS.upload,
        inputSchema: {
          type: 'object',
          properties: {
            js: { type: 'string', description: "Valid Espruino JavaScript code to save and run" }
          },
          required: ['js'],
        },
        outputSchema: {
          type: "string",
          description: "The devices's response to executing the code supplied",
        },
        annotations: {
          readOnlyHint: false,
          consequentialHint: true,
          untrustedContentHint: true // output comes from code running on the device
        },
        execute: async ({ js }) => await Espruino.API.upload(js)
      });
      modelContext.registerTool({
        name: 'display',
        description: DESCRIPTIONS.display,
        inputSchema: {
          type: 'object',
          properties: {
            instructions: { type: 'string', description: "Markdown formatted instructions that explain to the user how to use the code that has been uploaded to the device" }
          },
          required: ['instructions'],
        },
        annotations: {
          readOnlyHint: false,
          consequentialHint: false
        },
        execute: async ({ instructions }) => await Espruino.API.display(instructions),
      });
      modelContext.registerTool({
        name: 'prompt',
        description: DESCRIPTIONS.prompt,
        inputSchema: {
          type: 'object',
          properties: {
            instructions: { type: 'string', description: "Plain text that explains what we're asking the user for" }
          },
          required: ['instructions'],
        },
        annotations: {
          readOnlyHint: false,
          consequentialHint: true
        },
        execute: async ({ instructions }) => await Espruino.API.prompt(instructions),
      });
      modelContext.registerTool({
        name: 'search_docs',
        description: DESCRIPTIONS.search_docs,
        inputSchema: {
          type: 'object',
          properties: {
            query: { type: 'string', description: "What to search for - function names (eg. 'setWatch', 'g.drawString'), part numbers (eg. 'BME280') or a few keywords (eg. 'deep sleep puck.js')" },
            type: { type: 'string', enum: ['all', 'api', 'tutorial', 'device', 'module', 'board', 'info', 'example', 'faq'], description: "Optional: only return this kind of result. 'api' is the built-in function reference, 'device' is drivers for external hardware, 'faq' is answers from the forum (otherwise at most " + FAQ_DEFAULT_MAX + " are returned)" },
            limit: { type: 'integer', description: "Optional: maximum number of results (default 8)" }
          },
          required: ['query'],
        },
        outputSchema: {
          type: "array",
          items: {
            type: "object",
            properties: {
              id: { type: "string", description: "Pass this to get_doc for the full text" },
              type: { type: "string" },
              title: { type: "string" },
              url: { type: "string" },
              snippet: { type: "string" }
            }
          }
        },
        annotations: {
          readOnlyHint: true,
          consequentialHint: false
        },
        execute: async ({ query, type, limit }) => await Espruino.API.searchDocs(query, { type, limit }),
      });
      modelContext.registerTool({
        name: 'get_doc',
        description: DESCRIPTIONS.get_doc,
        inputSchema: {
          type: 'object',
          properties: {
            id: { type: 'string', description: "An id from search_docs, or a function/class/page name" },
            offset: { type: 'integer', description: "Optional: character offset to continue reading a long entry from" }
          },
          required: ['id'],
        },
        outputSchema: {
          type: "string",
          description: "Markdown text of the documentation entry",
        },
        annotations: {
          readOnlyHint: true,
          consequentialHint: false
        },
        execute: async ({ id, offset }) => await Espruino.API.getDoc(id, { offset }),
      });
    }
    // Add AI icon (if on device AI possible)
    if (modelContext && ('LanguageModel' in globalThis) && Espruino.Config.AI_BETA) {
      Espruino.Core.App.addIcon({
        id: "ai",
        icon: "star",
        title : "AI Code creation",
        area: {
          name: "terminal",
          position: "bottom"
        },
        click: function(){
          Espruino.API.prompt("What would you like to do?").then(response => {
            handleUserRequest(response);
          });
        }
      });
    }
  }

  async function handleUserRequest(userPrompt) {
    if (!('LanguageModel' in globalThis)) {
      log("LanguageModel API is not supported in this browser.");
      return;
    }

    const modelContext = getModelContext();
    let tools = await modelContext.getTools();
    let deviceInfo = Espruino.Core.Env.getData();
    let initialPrompt = `You are an agent tasked with writing JavaScript code for an Espruino Microcontroller.
Espruino's APIs differ from Node.js and Arduino, so before writing code use the "search_docs" and "get_doc" tools
to look up the functions, modules and wiring you need rather than guessing. Whenever possible you should upload
and test code yourself with the "eval" or "upload" tools rather than asking the user to do it. If you have a question
that can be answered by querying the board with the "eval" tool then you should try that before prompting the user.
${Espruino.Core.Serial.isConnected()?`You are connected to a board ${deviceInfo.info?`(${deviceInfo.info.name})`:``} and can use the "info" tool to find information about it. Do not disconnect unless instructed.`:
`You are not currently connected to a board but you can check on available boards with the "devices" tool and can connect with "connect".`}
`;
    console.log("LLM Prompt", initialPrompt);
    let options = {
      expectedInputs: [
        { type: "text", languages: ["en"] }
      ],
      expectedOutputs: [
   //     { type: "text", languages: ["en"] },
        { type: "tool-call" }
      ],
      initialPrompts: [
        {
          role: "system",
          content: initialPrompt
        }
      ],
      tools : tools,
      monitor(m) {
        let lastLoaded = 0; // e.loaded is cumulative, 0..1
        m.addEventListener('downloadprogress', (e) => {
          console.log(`LLM Downloaded ${e.loaded * 100}%`);
          if (!Espruino.Core.Status.hasProgress())
            Espruino.Core.Status.setStatus("Downloading LLM...", 1);
          Espruino.Core.Status.incrementProgress(e.loaded - lastLoaded);
          lastLoaded = e.loaded;
          if (e.loaded >= 1)
            Espruino.Core.Status.setStatus("LLM Downloaded.");
        });
      },
    };

    const availability = await LanguageModel.availability(options);
    console.log("LanguageModel.availability = "+availability);
    if (availability === "unavailable" || availability === "no") {
      log("Language model is not available on this device.");
      return;
    }

    Espruino.Core.Status.setStatus("Loading AI...")
    const session = await LanguageModel.create(options);

    Espruino.Core.Status.setStatus("AI Working...")
    let result = await session.prompt(userPrompt);
    while (result) {
      console.log("Result from LanguageModel:", result);
      let responses = [];
      let cancelled = false;
      let promise = Promise.resolve();
      // If the model is also calling tools, any text is just commentary, not a question
      let hasToolCall = result.some(r => r.type=="tool-call");
      result.forEach(r => {
        if (r.type=="text") {
          /* The model often replies with plain text when it really wants an answer
          (rather than calling the 'prompt' tool) - so treat text as a prompt and send
          the user's reply back to the model as text */
          console.log("AI Text:", r.value);
          if (!r.value || !r.value.trim()) return; // ignore empty text
          if (hasToolCall) {
            Espruino.API.display(r.value.trim());
            return;
          }
          promise = promise.then(() => {
            Espruino.Core.Status.setStatus("AI waiting for user input...");
            return Espruino.API.prompt(r.value);
          }).then(reply => {
            responses.push({ type: "text", value: (reply===undefined)?"":String(reply) });
          }, err => {
            cancelled = true; // user pressed Ctrl-C - stop the conversation
          });
        } else if (r.type=="tool-call") {
          Espruino.Core.Status.setStatus("AI using tools...");
          let call = r.value;
          let tool = tools.find(t=>t.name==call.name);
          console.log("AI Tool call:", call.name, call.arguments);
          promise = promise.then(() => {
            return modelContext.executeTool(tool, call.arguments);
          }).then(r => {
            if (tool.name != "display")
            responses.push({
              type: "tool-response",
              value : new LanguageModelToolSuccess({
                callId: call.callId,
                name: call.name,
                result: [{ type: "object", value: r }]
              })
            });
          }).catch(err => responses.push({
            type: "tool-response",
            value : new LanguageModelToolError({
              callId: call.callId,
              name: call.name,
              errorMessage: err?err.toString():"Unknown error"
            })
          }));
        } else
          log("Unknown result type "+r.type)
      });
      await promise;
      console.log("Response to LanguageModel:", responses);
      if (cancelled) {
        log("AI request cancelled.");
        result = undefined;
      } else if (responses.length) {
        Espruino.Core.Status.setStatus("AI Working...")
        result = await session.prompt([
          {
            role: "user",
            content: responses
          }
        ]);
      } else result = undefined; // no tools to call - assume we're done!
    }
    Espruino.Core.Status.setStatus("AI finished.")
    // 6. Clean up memory when done with the session
    session.destroy();
  }

  Espruino.Plugins.AI = {
    init : init,
  };
}());
