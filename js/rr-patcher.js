/* Retro Rework Patcher — moteur commun et interface (prototype).
 *
 * Tout est traité dans le navigateur : la ROM du visiteur n'est jamais envoyée sur un serveur.
 * Dépendances (chargées avant ce fichier) :
 *   - RomPatcher.js v3.2.1 (MIT, Marc Robledo) : BinFile, HashCalculator, modules de formats, RomPatcher ;
 *   - rr-sha256.js (RRSha256) ; rr-i18n.js (RR_STRINGS, RR_LANGUAGES).
 *
 * Utilisation :
 *   RRPatcher.mount(element, { configUrl: 'games/super-r-type.json', baseUrl: '<racine du patcheur>/' });
 * ou index.html?game=super-r-type[&lang=fr|en]
 */
(function (global) {
	'use strict';

	/* ------------------------------------------------------------------ cœur (sans interface) */

	function rrError(code, params, detail) {
		const e = new Error(code);
		e.rrCode = code; e.rrParams = params || {}; e.rrDetail = detail || '';
		return e;
	}

	const RRCore = {
		/** Vrai si la valeur est une empreinte SHA-256 (64 caractères hexadécimaux). */
		isSha256(v) { return typeof v === 'string' && /^[0-9a-f]{64}$/i.test(v); },

		/**
		 * Vérifie les champs indispensables à une application sûre ; normalise les empreintes en minuscules.
		 * L'empreinte du résultat (output.sha256) est obligatoire : sans elle, aucun fichier n'est proposé.
		 * Retourne la liste des problèmes (vide si la configuration est utilisable).
		 */
		validateConfig(cfg) {
			const problems = [];
			if (!cfg || typeof cfg !== 'object') return ['configuration absente'];
			if (!cfg.output || typeof cfg.output !== 'object') problems.push('output manquant');
			else {
				if (!RRCore.isSha256(cfg.output.sha256)) problems.push('output.sha256 manquant ou invalide');
				else cfg.output.sha256 = cfg.output.sha256.toLowerCase();
				if (typeof cfg.output.fileName !== 'string' || !cfg.output.fileName.trim()) problems.push('output.fileName manquant');
			}
			if (!cfg.patch || typeof cfg.patch.url !== 'string' || !cfg.patch.url) problems.push('patch.url manquant');
			else if (RRCore.isSha256(cfg.patch.sha256)) cfg.patch.sha256 = cfg.patch.sha256.toLowerCase();
			(cfg.inputs || []).forEach(i => { if (RRCore.isSha256(i.sha256)) i.sha256 = i.sha256.toLowerCase(); });
			return problems;
		},

		/** Retire un en-tête de copieur (ex. 512 octets SNES) si la taille le trahit. */
		stripCopierHeader(bytes, headerSize) {
			if (headerSize && bytes.length > headerSize && bytes.length % 1024 === headerSize)
				return { bytes: bytes.slice(headerSize), removed: true };
			return { bytes: bytes, removed: false };
		},

		/** Identifie une ROM d'après son SHA-256 dans la configuration du jeu. */
		identify(cfg, sha) {
			if (cfg.output && cfg.output.sha256 === sha) return { kind: 'output' };
			const input = (cfg.inputs || []).find(i => i.sha256 === sha);
			return input ? { kind: 'input', input } : null;
		},

		/** Applique un patch (IPS, BPS, UPS…) avec RomPatcher.js, sans toucher aux octets reçus. */
		applyPatchBytes(romBytes, patchBytes) {
			const romBin = new BinFile(romBytes.slice().buffer);      // copie : la ROM source reste intacte
			const patchBin = new BinFile(patchBytes.slice().buffer);
			const patch = RomPatcher.parsePatchFile(patchBin);
			if (!patch) throw rrError('PATCH_FORMAT');
			if (!RomPatcher.validateRom(romBin, patch)) throw rrError('PATCH_SOURCE_MISMATCH');
			const out = RomPatcher.applyPatch(romBin, patch, { requireValidation: true, outputSuffix: false });
			const u8 = out._u8array;
			return new Uint8Array(u8.buffer.slice(u8.byteOffset, u8.byteOffset + out.fileSize));
		},

		/** Télécharge le patch officiel et vérifie son empreinte. */
		async loadOfficialPatch(cfg, baseUrl) {
			let res;
			try { res = await fetch(new URL(cfg.patch.url, baseUrl), { cache: 'no-cache' }); }
			catch (e) { throw rrError('PATCH_DOWNLOAD', {}, String(e)); }
			if (!res.ok) throw rrError('PATCH_DOWNLOAD', {}, 'HTTP ' + res.status);
			const bytes = new Uint8Array(await res.arrayBuffer());
			const sha = await RRSha256.sha256(bytes);
			if (cfg.patch.sha256 && sha !== cfg.patch.sha256) throw rrError('PATCH_INTEGRITY', {}, 'SHA-256 ' + sha);
			return bytes;
		}
	};

	/* ------------------------------------------------------------------ zip : lecture (entrée), écriture (paquet)
	 * Facultatif, par jeu :
	 *   cfg.zipInput = { headerHex, headerSize, parts: [ {crc32}, {interleave:[crc32, crc32]} ] }
	 *     le visiteur peut donner un zip (ex. jeu de ROM MAME) : ses fichiers sont reconnus par CRC-32 et mis
	 *     bout à bout (ou entrelacés octet par octet) derrière l'en-tête ; le résultat est identifié par son SHA-256
	 *     comme n'importe quelle ROM (cfg.inputs).
	 *   cfg.package = { fileName, files: [ {path, source:'result'} | {path, url, sha256}
	 *                                       | {path, zip:[ {name, offset, size, step, crc32} ]} ] }
	 *     le téléchargement est un zip (sans compression) : le jeu patché, des fichiers du dépôt vérifiés par
	 *     SHA-256, et des zips découpés dans le jeu patché (ex. jeu de ROM MAME), chaque morceau vérifié par CRC-32.
	 */
	const CRC_T = new Int32Array(256);
	for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; CRC_T[n] = c; }
	function crc32(d) { let c = -1; for (let i = 0; i < d.length; i++) c = CRC_T[(c ^ d[i]) & 0xff] ^ (c >>> 8); return (c ^ -1) >>> 0; }
	const hex8 = v => ('0000000' + v.toString(16)).slice(-8);

	const RRZip = {
		isZip(b) { return b.length > 22 && b[0] === 0x50 && b[1] === 0x4b && b[2] === 3 && b[3] === 4; },

		/** Liste les fichiers d'un zip (répertoire central) : { name, crc, method, csize, size, data() }. */
		list(b) {
			const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
			let e = -1;
			for (let i = b.length - 22; i >= Math.max(0, b.length - 65557); i--) if (dv.getUint32(i, true) === 0x06054b50) { e = i; break; }
			if (e < 0) throw rrError('ZIP_READ');
			const count = dv.getUint16(e + 10, true);
			let p = dv.getUint32(e + 16, true);
			const out = [], dec = new TextDecoder();
			for (let n = 0; n < count; n++) {
				if (dv.getUint32(p, true) !== 0x02014b50) throw rrError('ZIP_READ');
				const method = dv.getUint16(p + 10, true), crc = dv.getUint32(p + 16, true);
				const csize = dv.getUint32(p + 20, true), size = dv.getUint32(p + 24, true);
				const nl = dv.getUint16(p + 28, true), xl = dv.getUint16(p + 30, true), cl = dv.getUint16(p + 32, true);
				const lho = dv.getUint32(p + 42, true);
				const name = dec.decode(b.subarray(p + 46, p + 46 + nl));
				out.push({ name, crc, method, csize, size, async data() {
					const ds = lho + 30 + dv.getUint16(lho + 26, true) + dv.getUint16(lho + 28, true);
					const raw = b.subarray(ds, ds + csize);
					let u;
					if (method === 0) u = raw.slice();
					else if (method === 8) {
						if (typeof DecompressionStream !== 'function') throw rrError('BROWSER');
						u = new Uint8Array(await new Response(new Blob([raw]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer());
					} else throw rrError('ZIP_READ', {}, 'méthode ' + method);
					if (u.length !== size || crc32(u) !== crc) throw rrError('ZIP_READ', {}, name + ' : CRC');
					return u;
				} });
				p += 46 + nl + xl + cl;
			}
			return out;
		},

		/** Refait le fichier source d'après cfg.zipInput (fichiers reconnus par CRC-32). */
		async assemble(b, spec) {
			const entries = RRZip.list(b), byCrc = {};
			entries.forEach(x => { byCrc[hex8(x.crc)] = x; });
			const need = [];
			spec.parts.forEach(pt => (pt.interleave || [pt.crc32]).forEach(c => need.push(c.toLowerCase())));
			const missing = need.filter(c => !byCrc[c]);
			if (missing.length) throw rrError('ZIP_MISSING', { count: missing.length }, 'CRC-32 ' + missing.join(', '));
			const chunks = [];
			for (const pt of spec.parts) {
				if (pt.interleave) {
					const a = await byCrc[pt.interleave[0].toLowerCase()].data(), c = await byCrc[pt.interleave[1].toLowerCase()].data();
					if (a.length !== c.length) throw rrError('ZIP_MISSING', { count: 1 });
					const r = new Uint8Array(a.length * 2);
					for (let i = 0; i < a.length; i++) { r[2 * i] = a[i]; r[2 * i + 1] = c[i]; }
					chunks.push(r);
				} else chunks.push(await byCrc[pt.crc32.toLowerCase()].data());
			}
			const head = new Uint8Array(spec.headerSize || spec.headerHex.length / 2);
			for (let i = 0; i < spec.headerHex.length / 2; i++) head[i] = parseInt(spec.headerHex.substr(2 * i, 2), 16);
			const total = chunks.reduce((s, c) => s + c.length, head.length), out = new Uint8Array(total);
			out.set(head, 0);
			let o = head.length;
			chunks.forEach(c => { out.set(c, o); o += c.length; });
			return out;
		},

		/** Zip sans compression : [{ name, data: Uint8Array }] -> Blob. Date fixe (1/1/2026), noms en UTF-8. */
		store(files) {
			const enc = new TextEncoder(), parts = [], central = [];
			const dosTime = 0, dosDate = ((2026 - 1980) << 9) | (1 << 5) | 1;
			let offset = 0;
			for (const f of files) {
				const name = enc.encode(f.name), crc = crc32(f.data), size = f.data.length;
				const lh = new DataView(new ArrayBuffer(30));
				lh.setUint32(0, 0x04034b50, true); lh.setUint16(4, 10, true); lh.setUint16(6, 0x0800, true);
				lh.setUint16(10, dosTime, true); lh.setUint16(12, dosDate, true);
				lh.setUint32(14, crc, true); lh.setUint32(18, size, true); lh.setUint32(22, size, true); lh.setUint16(26, name.length, true);
				parts.push(lh.buffer, name, f.data);
				const ch = new DataView(new ArrayBuffer(46));
				ch.setUint32(0, 0x02014b50, true); ch.setUint16(4, 20, true); ch.setUint16(6, 10, true); ch.setUint16(8, 0x0800, true);
				ch.setUint16(12, dosTime, true); ch.setUint16(14, dosDate, true);
				ch.setUint32(16, crc, true); ch.setUint32(20, size, true); ch.setUint32(24, size, true);
				ch.setUint16(28, name.length, true); ch.setUint32(42, offset, true);
				central.push(ch.buffer, name);
				offset += 30 + name.length + size;
			}
			const cdSize = central.reduce((s, p) => s + p.byteLength, 0), end = new DataView(new ArrayBuffer(22));
			end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true);
			end.setUint32(12, cdSize, true); end.setUint32(16, offset, true);
			return new Blob(parts.concat(central, [end.buffer]), { type: 'application/zip' });
		},

		/** Compose le paquet décrit par cfg.package à partir du jeu patché (déjà vérifié). */
		async buildPackage(cfg, result, baseUrl) {
			const files = [];
			for (const f of cfg.package.files) {
				if (f.source === 'result') files.push({ name: f.path, data: result });
				else if (f.url) {
					let res;
					try { res = await fetch(new URL(f.url, baseUrl), { cache: 'no-cache' }); } catch (e) { throw rrError('PATCH_DOWNLOAD', {}, f.url); }
					if (!res.ok) throw rrError('PATCH_DOWNLOAD', {}, f.url + ' HTTP ' + res.status);
					const b = new Uint8Array(await res.arrayBuffer());
					if (await RRSha256.sha256(b) !== String(f.sha256).toLowerCase()) throw rrError('PATCH_INTEGRITY', {}, f.url);
					files.push({ name: f.path, data: b });
				} else if (f.zip) {
					const inner = f.zip.map(z => {
						const d = new Uint8Array(z.size);
						for (let i = 0, o = z.offset; i < z.size; i++, o += z.step || 1) d[i] = result[o];
						if (hex8(crc32(d)) !== z.crc32.toLowerCase()) throw rrError('RESULT_MISMATCH', {}, z.name + ' : CRC-32');
						return { name: z.name, data: d };
					});
					files.push({ name: f.path, data: new Uint8Array(await RRZip.store(inner).arrayBuffer()) });
				}
			}
			return RRZip.store(files);
		}
	};

	/* ------------------------------------------------------------------ interface */

	const STEP_SELECT = 'select', STEP_PREREQ = 'prereq', STEP_READY = 'ready', STEP_DONE = 'done';

	function pickLanguage() {
		const fromUrl = new URLSearchParams(location.search).get('lang');
		if (fromUrl && RR_LANGUAGES.includes(fromUrl)) return fromUrl;
		try { const s = localStorage.getItem('rr-patcher-lang'); if (s && RR_LANGUAGES.includes(s)) return s; } catch (e) { /* stockage indisponible */ }
		const nav = (navigator.language || 'en').slice(0, 2).toLowerCase();
		return RR_LANGUAGES.includes(nav) ? nav : RR_LANGUAGES[RR_LANGUAGES.length - 1];
	}

	function formatSize(n) {
		return n < 1024 ? n + ' o' : n < 1048576 ? (n / 1024).toFixed(0) + ' Ko' : (n / 1048576).toFixed(2) + ' Mo';
	}

	function el(tag, attrs, children) {
		const node = document.createElement(tag);
		for (const k in (attrs || {})) {
			if (k === 'text') node.textContent = attrs[k];
			else if (k === 'onclick' || k === 'onchange') node[k] = attrs[k];
			else if (attrs[k] !== false && attrs[k] != null) node.setAttribute(k, attrs[k]);
		}
		(children || []).forEach(c => c && node.appendChild(c));
		return node;
	}

	let instances = 0;

	class Patcher {
		constructor(root, cfg, baseUrl, opts) {
			this.root = root; this.cfg = cfg; this.baseUrl = baseUrl;
			this.uid = 'rrp' + (++instances);   // identifiants HTML uniques (plusieurs patcheurs par page)
			this.lang = (opts && opts.lang) || pickLanguage();
			this.onBack = opts && opts.onBack;   // retour au choix de la version (jeu en plusieurs versions)
			this.configProblems = RRCore.validateConfig(cfg);
			this.reset();
		}

		/** Refuse toute opération si la configuration ne garantit pas la vérification du résultat. */
		assertConfig() {
			if (this.configProblems.length) throw rrError('CONFIG_INVALID', {}, this.configProblems.join(' ; '));
		}

		t(key, params) {
			const dict = RR_STRINGS[this.lang] || RR_STRINGS.en;
			let s = dict[key] != null ? dict[key] : (RR_STRINGS.en[key] || key);
			if (this.cfg.texts && this.cfg.texts[key]) s = this.local(this.cfg.texts[key]) || s;   // texte propre au jeu (facultatif)
			const all = Object.assign({ game: this.cfg.game, version: this.cfg.version, extensions: (this.cfg.extensions || []).join(', ') }, params || {});
			return s.replace(/\{(\w+)\}/g, (m, k) => all[k] != null ? all[k] : m);
		}
		local(obj) { return obj ? (obj[this.lang] || obj.en || obj.fr || '') : ''; }

		reset() {
			if (this.outputUrl) URL.revokeObjectURL(this.outputUrl);
			this.state = { step: STEP_SELECT, busy: false, notes: [], error: null, info: null, input: null, prereqIndex: 0, tech: [] };
			this.romBytes = null; this.romSha = null; this.workBytes = null; this.output = null; this.outputUrl = null; this.outputName = null;
			if (this.configProblems.length) { this.fail(rrError('CONFIG_INVALID', {}, this.configProblems.join(' ; '))); return; }
			this.render();
		}

		fail(err) {
			const code = err && err.rrCode;
			const map = {
				UNKNOWN_ROM: ['errUnknown', 'errUnknownHelp'], NOT_ROM: ['errNotRom'], TOO_BIG: ['errTooBig'],
				PREREQ_WRONG: ['errPrereqWrong'], PATCH_DOWNLOAD: ['errPatchDownload'], PATCH_INTEGRITY: ['errPatchIntegrity'],
				RESULT_MISMATCH: ['errResult'], SOURCE_ALTERED: ['errResult'], BROWSER: ['errBrowser'],
				CONFIG_INVALID: ['errConfig'], ZIP_READ: ['errZipRead'], ZIP_MISSING: ['errZipMissing', 'errUnknownHelp']
			};
			const keys = map[code] || ['errGeneric'];
			this.state.error = { keys, params: Object.assign({ expected: this.local(this.cfg.expectedText) || this.cfg.game }, (err && err.rrParams) || {}), detail: (err && (err.rrDetail || (!code && err.message))) || '' };
			this.state.busy = false;
			if (!code && global.console) console.error(err);
			this.render();
		}

		async readFile(file) {
			if (typeof file.arrayBuffer === 'function') return new Uint8Array(await file.arrayBuffer());
			if (typeof FileReader !== 'function') throw rrError('BROWSER');
			return new Uint8Array(await new Promise((ok, ko) => { const r = new FileReader(); r.onload = () => ok(r.result); r.onerror = ko; r.readAsArrayBuffer(file); }));
		}

		async onRomSelected(file) {
			if (!file) return;
			this.reset();
			if (this.configProblems.length) return;   // déjà signalé par reset()
			this.state.busy = true; this.state.fileName = file.name; this.render();
			try {
				if (file.size > (this.cfg.maxRomSize || 67108864)) throw rrError('TOO_BIG');
				if (file.size < 0x8000) throw rrError('NOT_ROM', { size: formatSize(file.size) });
				const raw = await this.readFile(file);
				let bytes, removed = false;
				if (this.cfg.zipInput && RRZip.isZip(raw)) {
					bytes = await RRZip.assemble(raw, this.cfg.zipInput);
					this.state.tech.push(['ZIP', this.t('zipRebuilt', { size: formatSize(bytes.length) })]);
				} else ({ bytes, removed } = RRCore.stripCopierHeader(raw, this.cfg.copierHeader));
				const sha = await RRSha256.sha256(bytes);
				this.state.tech.push(['ROM', `${file.name} — ${formatSize(raw.length)}`], ['SHA-256', sha]);
				const id = RRCore.identify(this.cfg, sha);
				if (!id) throw rrError('UNKNOWN_ROM', { expected: this.local(this.cfg.expectedText) || this.cfg.game });
				if (id.kind === 'output') { this.state.busy = false; this.state.info = 'errAlreadyPatched'; this.render(); return; }
				this.romBytes = bytes; this.romSha = sha; this.workBytes = bytes;
				this.state.input = id.input;
				this.state.notes.push(['romOk', { labelOf: id.input }]);
				if (removed) this.state.notes.push(['headerRemoved']);
				this.state.prereqIndex = 0;
				this.state.step = (id.input.prerequisites || []).length ? STEP_PREREQ : STEP_READY;
				this.state.busy = false;
				this.render();
			} catch (e) { this.fail(e); }
		}

		currentPrereq() { return (this.state.input.prerequisites || [])[this.state.prereqIndex]; }

		async onPrereqSelected(file) {
			const pre = this.currentPrereq();
			if (!file || !pre) return;
			this.state.error = null; this.state.busy = true; this.render();
			try {
				const patchBytes = await this.readFile(file);
				let result;
				try { result = RRCore.applyPatchBytes(this.workBytes, patchBytes); }
				catch (e) { throw rrError('PREREQ_WRONG', { name: pre.name }, e.rrCode || e.message); }
				const sha = await RRSha256.sha256(result);
				if (pre.resultSha256 && sha !== pre.resultSha256) throw rrError('PREREQ_WRONG', { name: pre.name }, 'SHA-256 ' + sha);
				this.workBytes = result;
				this.state.tech.push([pre.name, 'SHA-256 ' + sha]);
				this.state.notes.push(['prereqOk', { name: pre.name }]);
				this.state.prereqIndex++;
				if (!this.currentPrereq()) this.state.step = STEP_READY;
				this.state.busy = false;
				this.render();
			} catch (e) { this.fail(e); }
		}

		async onApply() {
			this.state.error = null; this.state.busy = true; this.render();
			try {
				this.assertConfig();
				const patchBytes = await RRCore.loadOfficialPatch(this.cfg, this.baseUrl);
				let result;
				try { result = RRCore.applyPatchBytes(this.workBytes, patchBytes); }
				catch (e) { throw rrError('RESULT_MISMATCH', {}, e.rrCode || e.message); }
				const sha = await RRSha256.sha256(result);
				this.state.tech.push(['Retro Rework', 'SHA-256 ' + sha]);
				this.assertConfig();   // empreinte de sortie obligatoire : jamais de téléchargement sans comparaison
				if (sha !== this.cfg.output.sha256) throw rrError('RESULT_MISMATCH', {}, 'SHA-256 ' + sha);
				if (await RRSha256.sha256(this.romBytes) !== this.romSha) throw rrError('SOURCE_ALTERED');
				this.output = result;
				if (this.cfg.package) {
					const zip = await RRZip.buildPackage(this.cfg, result, this.baseUrl);
					this.outputName = this.cfg.package.fileName;
					this.outputUrl = URL.createObjectURL(zip);
					this.state.tech.push([this.cfg.package.fileName, formatSize(zip.size)]);
				} else {
					this.outputName = this.cfg.output.fileName;
					this.outputUrl = URL.createObjectURL(new Blob([result], { type: 'application/octet-stream' }));
				}
				this.state.step = STEP_DONE; this.state.busy = false;
				this.state.notes.push(['patchOk']);
				this.render();
			} catch (e) { this.fail(e); }
		}

		setLang(lang) {
			this.lang = lang;
			try { localStorage.setItem('rr-patcher-lang', lang); } catch (e) { /* stockage indisponible */ }
			this.render();
		}

		/* ---------------- rendu ---------------- */
		render() {
			const s = this.state, cfg = this.cfg, step = s.step;
			const stepIndex = { [STEP_SELECT]: 1, [STEP_PREREQ]: 2, [STEP_READY]: 2, [STEP_DONE]: 3 }[step];
			const box = el('div', { class: 'rrp' });
			if (this.onBack)
				box.appendChild(el('p', { class: 'rrp-back' }, [el('button', { type: 'button', class: 'rrp-btn rrp-btn-ghost', onclick: () => this.onBack(), text: '← ' + this.t('changeVersion') }),
					el('span', { class: 'rrp-muted', text: ' ' + this.t('variantNow', { system: this.cfg.system || '' }) })]));

			// en-tête : titre + langues
			const langs = el('div', { class: 'rrp-langs', role: 'group', 'aria-label': this.t('langLabel') },
				RR_LANGUAGES.map(l => el('button', { type: 'button', class: 'rrp-lang' + (l === this.lang ? ' is-active' : ''), 'aria-pressed': l === this.lang ? 'true' : 'false', text: l.toUpperCase(), onclick: () => this.setLang(l) })));
			box.appendChild(el('div', { class: 'rrp-head' }, [el('h2', { class: 'rrp-title', text: this.t('title') }), langs]));
			box.appendChild(el('p', { class: 'rrp-intro', text: this.t('intro') }));
			box.appendChild(el('p', { class: 'rrp-privacy', text: '🔒 ' + this.t('privacy') }));
			// Fichiers indispensables en plus de la ROM (facultatif, par jeu) : cfg.requiredFiles = { title, text, linkText, url }.
			const req = cfg.requiredFiles;
			const reqBox = (compact) => (req && /^https:\/\//.test(req.url || '')) ? el('div', { class: 'rrp-alert rrp-alert-warn rrp-required', role: 'note' }, [
				el('p', { class: 'rrp-strong', text: '⚠ ' + this.local(req.title) }),
				compact ? null : el('p', { text: this.local(req.text) }),
				el('p', {}, [el('a', { href: req.url, class: 'rrp-btn rrp-btn-primary', text: '⬇ ' + this.local(req.linkText) })])
			]) : null;
			const reqTop = reqBox(false);
			if (reqTop) box.appendChild(reqTop);

			const card = (n, titleKey, content) => el('section', { class: 'rrp-step' + (n === stepIndex ? ' is-current' : '') + (n < stepIndex ? ' is-done' : '') }, [
				el('div', { class: 'rrp-step-head' }, [el('span', { class: 'rrp-num', text: n < stepIndex ? '✓' : String(n) }), el('h3', { text: this.t(titleKey) })]),
				el('div', { class: 'rrp-step-body' }, content)
			]);

			// Étape 1
			const romInput = el('input', { type: 'file', id: this.uid + '-rom', 'data-role': 'rom', class: 'rrp-file', accept: (cfg.extensions || []).join(','), disabled: this.configProblems.length ? 'disabled' : false });
			romInput.onchange = () => this.onRomSelected(romInput.files[0]);
			box.appendChild(card(1, 'step1', [
				el('p', { class: 'rrp-help', text: this.t('step1Help') }),
				el('label', { for: this.uid + '-rom', class: 'rrp-btn' + (step === STEP_SELECT && !this.configProblems.length ? ' rrp-btn-primary' : ' rrp-btn-ghost'), 'aria-disabled': this.configProblems.length ? 'true' : false, style: this.configProblems.length ? 'opacity:.5;cursor:not-allowed' : false }, [el('span', { text: s.fileName ? s.fileName : this.t('chooseRom') })]),
				romInput
			]));

			// Étape 2
			const body2 = [];
			if (step === STEP_SELECT) body2.push(el('p', { class: 'rrp-muted', text: s.busy ? this.t('checking') : this.t('waitingRom') }));
			s.notes.forEach(([k, p]) => body2.push(el('p', { class: 'rrp-ok', text: this.t(k, p && p.labelOf ? { label: this.local(p.labelOf.label) } : p) })));
			if (step === STEP_PREREQ) {
				const pre = this.currentPrereq();
				const preInput = el('input', { type: 'file', id: this.uid + '-pre', 'data-role': 'prereq', class: 'rrp-file', accept: (pre.accept || []).join(',') });
				preInput.onchange = () => this.onPrereqSelected(preInput.files[0]);
				body2.push(el('div', { class: 'rrp-prereq' }, [
					el('p', { class: 'rrp-strong', text: this.t('needsPrereq', { name: pre.name, author: pre.author }) }),
					el('p', { class: 'rrp-help', text: this.t('prereqHelp') }),
					el('p', {}, [el('a', { href: pre.url, target: '_blank', rel: 'noopener noreferrer', class: 'rrp-link', text: this.t('prereqLink', { name: pre.name }) + ' ↗' })]),
					el('label', { for: this.uid + '-pre', class: 'rrp-btn rrp-btn-primary' }, [el('span', { text: this.t('choosePrereq', { name: pre.name }) })]),
					preInput
				]));
			}
			if (step === STEP_READY)
				body2.push(el('button', { type: 'button', class: 'rrp-btn rrp-btn-primary', disabled: s.busy ? 'disabled' : false, onclick: () => this.onApply(), text: s.busy ? this.t('applying') : this.t('apply') }));
			box.appendChild(card(2, 'step2', body2));

			// Étape 3
			const body3 = [];
			if (step === STEP_DONE) {
				body3.push(el('a', { class: 'rrp-btn rrp-btn-primary rrp-download', href: this.outputUrl, download: this.outputName, text: '⬇ ' + this.t('download', { file: this.outputName }) }));
				body3.push(el('p', { class: 'rrp-help', text: this.local(cfg.downloadHelp) || this.t('downloadHelp') }));
				const reqAgain = reqBox(true);
				if (reqAgain) body3.push(reqAgain);
			}
			box.appendChild(card(3, 'step3', body3));

			// Messages
			if (s.info) box.appendChild(el('div', { class: 'rrp-alert rrp-alert-info', role: 'status' }, [el('p', { text: this.t(s.info) })]));
			if (s.error) box.appendChild(el('div', { class: 'rrp-alert rrp-alert-error', role: 'alert' }, s.error.keys.map(k => el('p', { text: this.t(k, Object.assign({ detail: s.error.detail }, s.error.params)) }))));
			if (!this.configProblems.length && (step !== STEP_SELECT || s.error || s.info))
				box.appendChild(el('button', { type: 'button', class: 'rrp-btn rrp-btn-ghost rrp-restart', onclick: () => this.reset(), text: this.t('restart') }));

			// Détails techniques (repliés)
			if (s.tech.length || (s.error && s.error.detail)) {
				const rows = s.tech.map(([k, v]) => el('div', { class: 'rrp-tech-row' }, [el('span', { text: k }), el('code', { text: v })]));
				if (s.error && s.error.detail) rows.push(el('div', { class: 'rrp-tech-row' }, [el('span', { text: 'Info' }), el('code', { text: s.error.detail })]));
				box.appendChild(el('details', { class: 'rrp-tech' }, [el('summary', { text: this.t('details') })].concat(rows)));
			}
			if (cfg.links && cfg.links.credits)
				box.appendChild(el('p', { class: 'rrp-foot' }, [el('a', { href: cfg.links.credits, target: '_blank', rel: 'noopener noreferrer', text: this.t('credits') + ' ↗' })]));

			this.root.replaceChildren(box);
			this.root.setAttribute('lang', this.lang);
			postHeight();
		}
	}

	/* Hauteur transmise à la page parente quand le patcheur est dans une iframe. */
	function postHeight() {
		if (global.parent && global.parent !== global) {
			const h = Math.ceil(document.documentElement.getBoundingClientRect().height);
			global.parent.postMessage({ type: 'rr-patcher:height', height: h }, '*');
		}
	}
	if (typeof ResizeObserver === 'function') new ResizeObserver(postHeight).observe(document.documentElement);

	/* Jeu en plusieurs versions (ex. cartouche / CD) : games/<jeu>.json contient
	 *   "variants": [ { id, config: '<id du JSON de la version>', icon, label{fr,en}, description{fr,en} } ]
	 * Le visiteur choisit d'abord sa version, puis le patcheur habituel de cette version s'affiche.
	 * ?variant=<id> ouvre directement une version. */
	class VariantChooser {
		constructor(root, cfg, baseUrl) {
			this.root = root; this.cfg = cfg; this.baseUrl = baseUrl; this.lang = pickLanguage();
		}
		setLang(lang) { this.lang = lang; try { localStorage.setItem('rr-patcher-lang', lang); } catch (e) { /* stockage indisponible */ } this.render(); }
		setParam(id) {
			try { const u = new URL(location.href); if (id) u.searchParams.set('variant', id); else u.searchParams.delete('variant'); history.replaceState(null, '', u); } catch (e) { /* adresse non modifiable */ }
		}
		async open(v) {
			try {
				const res = await fetch(new URL('games/' + v.config + '.json', this.baseUrl), { cache: 'no-cache' });
				if (!res.ok) throw new Error('config HTTP ' + res.status);
				const cfg = await res.json();
				this.setParam(v.id);
				const p = new Patcher(this.root, cfg, this.baseUrl, { lang: this.lang, onBack: () => { this.lang = p.lang; if (p.outputUrl) URL.revokeObjectURL(p.outputUrl); this.setParam(null); this.render(); } });
				this.root.rrPatcher = p;
			} catch (e) {
				this.root.textContent = 'Retro Rework Patcher : configuration introuvable / configuration not found.';
				throw e;
			}
		}
		render() {
			const box = el('div', { class: 'rrp' });
			const langs = el('div', { class: 'rrp-langs', role: 'group', 'aria-label': this.t('langLabel') },
				RR_LANGUAGES.map(l => el('button', { type: 'button', class: 'rrp-lang' + (l === this.lang ? ' is-active' : ''), 'aria-pressed': l === this.lang ? 'true' : 'false', text: l.toUpperCase(), onclick: () => this.setLang(l) })));
			box.appendChild(el('div', { class: 'rrp-head' }, [el('h2', { class: 'rrp-title', text: this.t('title') }), langs]));
			box.appendChild(el('p', { class: 'rrp-intro', text: this.t('chooseVersionIntro') }));
			box.appendChild(el('p', { class: 'rrp-privacy', text: '🔒 ' + this.t('privacy') }));
			box.appendChild(el('div', { class: 'rrp-variants' }, this.cfg.variants.map(v =>
				el('button', { type: 'button', class: 'rrp-variant', onclick: () => this.open(v) }, [
					v.icon ? el('span', { class: 'rrp-variant-icon', 'aria-hidden': 'true', text: v.icon }) : null,
					el('span', { class: 'rrp-variant-label', text: this.local(v.label) }),
					el('span', { class: 'rrp-variant-desc', text: this.local(v.description) })
				]))));
			if (this.cfg.links && this.cfg.links.credits)
				box.appendChild(el('p', { class: 'rrp-foot' }, [el('a', { href: this.cfg.links.credits, target: '_blank', rel: 'noopener noreferrer', text: this.t('credits') + ' ↗' })]));
			this.root.replaceChildren(box);
			this.root.setAttribute('lang', this.lang);
			postHeight();
		}
	}
	VariantChooser.prototype.t = Patcher.prototype.t;
	VariantChooser.prototype.local = Patcher.prototype.local;

	async function mount(root, options) {
		const opts = options || {};
		const baseUrl = opts.baseUrl || document.baseURI;
		try {
			if (typeof Uint8Array !== 'function' || typeof fetch !== 'function') throw rrError('BROWSER');
			const res = await fetch(new URL(opts.configUrl, baseUrl), { cache: 'no-cache' });
			if (!res.ok) throw new Error('config HTTP ' + res.status);
			const cfg = await res.json();
			if (Array.isArray(cfg.variants) && cfg.variants.length) {
				const chooser = new VariantChooser(root, cfg, baseUrl);
				const want = new URLSearchParams(location.search).get('variant');
				const v = cfg.variants.find(x => x.id === want);
				if (v) await chooser.open(v); else chooser.render();
				return chooser;
			}
			const p = new Patcher(root, cfg, baseUrl);
			root.rrPatcher = p;
			return p;
		} catch (e) {
			root.textContent = 'Retro Rework Patcher : configuration introuvable / configuration not found.';
			throw e;
		}
	}

	/* Démarrage automatique : <div id="rr-patcher"></div> + ?game=<id> ou data-game="<id>" */
	function autoStart() {
		const root = document.getElementById('rr-patcher');
		if (!root) return;
		const theme = new URLSearchParams(location.search).get('theme');   // ?theme=light|dark (sinon : réglage du système)
		if (theme === 'light' || theme === 'dark') document.documentElement.setAttribute('data-theme', theme);
		const game = root.getAttribute('data-game') || new URLSearchParams(location.search).get('game') || '';
		if (!/^[a-z0-9-]+$/.test(game)) { root.textContent = 'Retro Rework Patcher : ?game=<id> manquant / missing.'; return; }
		mount(root, { configUrl: 'games/' + game + '.json', baseUrl: root.getAttribute('data-base') || document.baseURI });
	}
	if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', autoStart); else autoStart();

	global.RRCore = RRCore;
	global.RRPatcher = { mount };
})(window);
