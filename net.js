// Modo online: encontra o amigo pelo código da sala e abre uma conexão direta entre os dois aparelhos (WebRTC).
// O serviço de encontro só apresenta um ao outro; a luta não passa por ele. Fala o protocolo do PeerServer.
(() => {
	const local = location.protocol === 'http:';
	// Em casa (http) usa tools/play_local.py; publicado, o serviço público gratuito do PeerJS.
	const MEET = local ? `ws://${location.hostname}:${Number(location.port) + 1}/peerjs` : 'wss://0.peerjs.com/peerjs';
	const ICE = local ? [] : [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] }];
	const PREFIX = 'resenha-kombat-';
	// Sem letras e números que se confundem.
	const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
	const CODE_LENGTH = 5;
	const RETRY_MS = 2500;
	const GIVE_UP_MS = 90000;
	const REDIAL_MS = 4500;
	const CONNECT_MS = 15000;
	const MAX_QUEUE = 2000;

	const $ = (id) => document.getElementById(id);
	const random = (n) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (v) => ALPHABET[v % ALPHABET.length]).join('');
	const clean = (text) => text.toUpperCase().split('').filter((c) => ALPHABET.includes(c)).join('').slice(0, CODE_LENGTH);

	let inbox = [], room = null;

	const push = (text) => { if (inbox.length < MAX_QUEUE) inbox.push(text); };

	class Room {
		constructor(code, side) {
			this.code = code;
			this.side = side;
			this.me = PREFIX + (side === 0 ? code : `${code}-${random(8).toLowerCase()}`);
			this.friend = side === 1 ? PREFIX + code : null;
			this.token = random(12);
			this.done = false;
			this.open = false;
			this.began = Date.now();
			this.pending = [];
			this.answered = false;
			// Uma mensagem por vez, na ordem em que chegou.
			this.turn = Promise.resolve();
			this.meet();
			this.timer = setInterval(() => this.beat(), RETRY_MS);
		}

		meet() {
			if (this.done || this.open) return;
			const url = `${MEET}?key=peerjs&id=${this.me}&token=${this.token}&version=1.5.4`;
			const ws = this.ws = new WebSocket(url);
			ws.onmessage = (e) => { let m; try { m = JSON.parse(e.data); } catch (x) { return; } this.turn = this.turn.then(() => this.hear(m)).catch((x) => console.warn('sala:', x.message)); };
			ws.onclose = () => { if (this.ws === ws) { this.ws = null; if (!this.done && !this.open && !this.pc) status('Sem conexão com o serviço de salas. Tentando de novo...'); } };
		}

		// O serviço só aceita as mensagens de uma conexão WebRTC comum: OFFER, ANSWER e CANDIDATE.
		tell(type, call, extra) {
			if (this.ws && this.ws.readyState === 1 && this.friend) this.ws.send(JSON.stringify({ type, dst: this.friend, payload: { ...extra, type: 'data', connectionId: call } }));
		}

		// O celular derruba a conexão quando a pessoa sai para mandar o convite: aqui ela volta sozinha.
		beat() {
			if (this.done || this.open) return;
			if (!this.ws) this.meet();
			else if (this.ws.readyState === 1) this.ws.send('{"type":"HEARTBEAT"}');
			if (this.side === 1) {
				if (Date.now() - this.began > GIVE_UP_MS) { this.fail('Ninguém respondeu nessa sala. Confira o código com seu amigo.'); return; }
				if (!this.answered && Date.now() - this.began > 9000) status('Ainda não achei a sala. Confira o código e peça para seu amigo deixar o jogo aberto.');
				this.dial().catch((x) => console.warn('sala:', x.message));
			}
		}

		// Quem entra liga para a sala, e liga de novo enquanto ninguém atende.
		async dial() {
			if (!this.ws || this.ws.readyState !== 1) return;
			if (this.pc && Date.now() - this.pcBorn < (this.answered ? CONNECT_MS : REDIAL_MS)) return;
			this.answered = false;
			const call = 'dc_' + random(11).toLowerCase();
			const pc = this.peer(call);
			this.wire(pc.createDataChannel('safe'));
			this.wire(pc.createDataChannel('fast', { ordered: false, maxRetransmits: 0 }));
			await pc.setLocalDescription(await pc.createOffer());
			if (pc === this.pc) this.tell('OFFER', call, { sdp: pc.localDescription, label: 'safe', reliable: true, serialization: 'raw' });
		}

		async hear(m) {
			if (this.done || this.open) return;
			if (m.type === 'OPEN') {
				status(this.side === 0 ? 'Esperando seu amigo entrar...' : 'Procurando a sala...');
				if (this.side === 1) await this.dial();
				return;
			}
			if (m.type === 'ID-TAKEN') {
				// Pode ser a nossa própria conexão antiga; a próxima batida tenta de novo.
				status('Reconectando à sala...');
				return;
			}
			if (!m.payload || typeof m.src !== 'string') return;
			const { sdp, candidate, connectionId: call } = m.payload;
			if (m.type === 'OFFER' && this.side === 0 && sdp && m.src.startsWith(this.me + '-') && typeof call === 'string') {
				// Um amigo por vez; o mesmo pode religar, outro só se o primeiro não conectou.
				if (this.pc && this.friend !== m.src && Date.now() - this.pcBorn < CONNECT_MS) return;
				this.friend = m.src;
				const pc = this.peer(call);
				pc.ondatachannel = (e) => { if (pc === this.pc) this.wire(e.channel); };
				status('Amigo encontrado! Conectando...');
				await pc.setRemoteDescription(sdp);
				await pc.setLocalDescription(await pc.createAnswer());
				this.tell('ANSWER', call, { sdp: pc.localDescription });
			} else if (m.src !== this.friend || !this.pc || call !== this.call) {
				return;
			} else if (m.type === 'ANSWER' && this.side === 1 && sdp && !this.answered) {
				this.answered = true;
				status('Sala encontrada! Conectando...');
				await this.pc.setRemoteDescription(sdp);
			} else if (m.type === 'CANDIDATE' && candidate) {
				this.pending.push(candidate);
			}
			const pc = this.pc;
			while (pc && pc.remoteDescription && this.pending.length) await pc.addIceCandidate(this.pending.shift());
		}

		peer(call) {
			if (this.pc) this.pc.close();
			this.call = call;
			this.pending = [];
			this.channels = {};
			this.early = [];
			this.pcBorn = Date.now();
			const pc = this.pc = new RTCPeerConnection({ iceServers: ICE });
			pc.onicecandidate = (e) => { if (e.candidate && e.candidate.candidate) this.tell('CANDIDATE', call, { candidate: e.candidate }); };
			pc.onconnectionstatechange = () => {
				if (pc !== this.pc || this.done || pc.connectionState !== 'failed') return;
				if (this.open) this.lose();
				else { this.pc = null; this.answered = false; status('A rede bloqueou a conexão direta. Tentando de novo...'); }
			};
			return pc;
		}

		wire(channel) {
			const pc = this.pc;
			channel.onopen = () => {
				if (pc !== this.pc) return;
				this.channels[channel.label] = channel;
				if (this.channels.safe && this.channels.fast) this.ready();
			};
			channel.onmessage = (e) => { if (pc === this.pc && typeof e.data === 'string' && e.data.length < 600) { if (this.open) push(e.data.replace(/\n/g, '')); else this.early.push(e.data); } };
			channel.onclose = () => { if (pc === this.pc && this.open && !this.done) this.lose(); };
		}

		ready() {
			this.open = true;
			clearInterval(this.timer);
			if (this.ws) this.ws.close();
			inbox = [`!open ${this.side}`, ...this.early];
			hide();
		}

		send(text, fast) {
			const c = this.channels && this.channels[fast ? 'fast' : 'safe'];
			// Rede entupida: comando velho não serve, o próximo pacote leva tudo de novo.
			if (c && c.readyState === 'open' && !(fast && c.bufferedAmount > 4096)) c.send(text);
		}

		lose() { push('!lost'); this.close(); }

		fail(text) { this.close(); room = null; page('choose'); status(text); }

		close() {
			if (this.done) return;
			this.done = true;
			clearInterval(this.timer);
			const { ws, pc } = this;
			if (ws) ws.close();
			// Deixa o último aviso ("saí") chegar antes de fechar.
			if (pc) setTimeout(() => pc.close(), 400);
		}
	}

	const status = (text) => { $('sala-aviso').textContent = text; };
	const page = (name) => { for (const p of ['choose', 'host', 'join']) $('sala-' + p).hidden = p !== name; status(''); };
	const hide = () => { $('sala').hidden = true; $('sala-codigo').blur(); $('canvas').focus(); };
	const drop = () => { if (room) room.close(); room = null; };
	const link = () => `${location.origin}${location.pathname}?sala=${room.code}`;

	const host = () => { drop(); room = new Room(random(CODE_LENGTH), 0); page('host'); $('sala-letras').textContent = room.code; status('Abrindo a sala...'); };
	const join = () => {
		const code = clean($('sala-codigo').value);
		if (code.length !== CODE_LENGTH) { status(`O código tem ${CODE_LENGTH} letras ou números.`); return; }
		$('sala-codigo').blur();
		drop();
		room = new Room(code, 1);
		status('Procurando a sala...');
	};

	$('sala-criar').onclick = host;
	$('sala-entrar').onclick = () => { page('join'); $('sala-codigo').focus(); };
	$('sala-join').onsubmit = (e) => { e.preventDefault(); join(); };
	$('sala-codigo').oninput = (e) => { const v = clean(e.target.value); if (v !== e.target.value) e.target.value = v; };
	$('sala-convidar').onclick = async () => {
		const text = `Bora no Resenha Kombat? Código da sala: ${room.code}`;
		try {
			if (navigator.share) await navigator.share({ title: 'RESENHA KOMBAT', text, url: link() });
			else { await navigator.clipboard.writeText(`${text}\n${link()}`); status('Convite copiado! Cole na conversa e volte para cá.'); }
		} catch (e) { if (e.name !== 'AbortError') status(`Mande este endereço: ${link()}`); }
	};
	$('sala-fechar').onclick = () => {
		if ($('sala-choose').hidden) { drop(); page('choose'); return; }
		drop(); hide(); push('!cancel');
	};
	// O jogo lê o teclado da página inteira: o que se digita na sala fica na sala.
	for (const n of ['keydown', 'keyup', 'keypress']) $('sala').addEventListener(n, (e) => e.stopPropagation());
	addEventListener('visibilitychange', () => { if (!document.hidden && room) room.beat(); });
	addEventListener('pagehide', () => { if (room && room.open) room.send('x', false); });

	const invited = clean(new URLSearchParams(location.search).get('sala') || '');
	window.resenhaNet = {
		build: 'bf30323b89',
		openLobby() { $('sala').hidden = false; page('choose'); },
		close() { drop(); hide(); },
		send(text, fast) { if (room) room.send(text, fast); },
		poll() { const out = inbox.join('\n'); inbox = []; return out; },
		// Quem abre o link do convite cai direto na sala.
		invite() {
			if (invited.length !== CODE_LENGTH) return;
			history.replaceState(null, '', location.pathname + (new URLSearchParams(location.search).has('toque') ? '?toque' : ''));
			$('sala').hidden = false;
			page('join');
			$('sala-codigo').value = invited;
			join();
		},
	};
})();
