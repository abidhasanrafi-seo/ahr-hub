import { useCallback, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useAuth } from '../../contexts/AuthContext';
import { supabase } from '../../lib/supabase';
import type { Conversation, Message, Profile } from '../../lib/types';
import { Avatar } from '../../components/ui/Avatar';
import { Button } from '../../components/ui/Button';
import { Spinner } from '../../components/ui/Feedback';
import { timeAgo } from '../../lib/utils';

type CallState = {
  active: boolean;
  type: 'audio' | 'video';
  status: 'calling' | 'ringing' | 'connecting' | 'connected' | 'ended' | 'rejected' | 'missed';
  peerId: string | null;
};

export function MessagesPage() {
  const { profile: me } = useAuth();
  const [params] = useSearchParams();
  const [convs, setConvs] = useState<Conversation[]>([]);
  const [active, setActive] = useState<Conversation | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [text, setText] = useState('');
  const [loading, setLoading] = useState(true);
  const [newChatUser, setNewChatUser] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);
  const [friends, setFriends] = useState<Profile[]>([]);
  const [sendError, setSendError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [uploadingImg, setUploadingImg] = useState(false);
  const [call, setCall] = useState<CallState>({ active: false, type: 'audio', status: 'ended', peerId: null });
  const callRef = useRef(call);
  callRef.current = call;
  const [localStream, setLocalStream] = useState<MediaStream | null>(null);
  const [remoteStream, setRemoteStream] = useState<MediaStream | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const pcRef = useRef<RTCPeerConnection | null>(null);
  const localVideoRef = useRef<HTMLVideoElement>(null);
  const remoteVideoRef = useRef<HTMLVideoElement>(null);
  const callChannelRef = useRef<ReturnType<typeof supabase.channel> | null>(null);

  const loadFriends = useCallback(async () => {
    if (!me) return;
    const { data: rels } = await supabase
      .from('friendships')
      .select('user_id, friend_id')
      .or(`user_id.eq.${me.id},friend_id.eq.${me.id}`);
    const ids = (rels || []).map((r) => (r.user_id === me.id ? r.friend_id : r.user_id));
    if (!ids.length) {
      const { data: all } = await supabase.from('profiles').select('*').neq('id', me.id).limit(20);
      setFriends((all as Profile[]) || []);
      return;
    }
    const { data: fps } = await supabase.from('profiles').select('*').in('id', ids).order('display_name');
    setFriends((fps as Profile[]) || []);
  }, [me]);

  const loadConvs = useCallback(async () => {
    if (!me) return;
    try {
      const { data, error } = await supabase
        .from('conversations')
        .select('*')
        .or(`user_a.eq.${me.id},user_b.eq.${me.id}`)
        .order('created_at', { ascending: false });
      if (error) { console.error('loadConvs error:', error.message); return; }
    const rows = (data as Conversation[]) || [];
    const enriched = await Promise.all(rows.map(async (c) => {
      const otherId = c.user_a === me.id ? c.user_b : c.user_a;
      const { data: prof } = await supabase.from('profiles').select('*').eq('id', otherId).single();
      const { data: last } = await supabase
        .from('messages')
        .select('*')
        .eq('conversation_id', c.id)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      const { count: unread } = await supabase
        .from('messages')
        .select('*', { count: 'exact', head: true })
        .eq('conversation_id', c.id)
        .neq('sender_id', me.id)
        .is('read_at', null);
      return { ...c, other: prof as Profile, last_message: last as Message | undefined, unread_count: unread ?? 0 };
    }));
    enriched.sort((a, b) => new Date(b.last_message?.created_at || b.created_at).getTime() - new Date(a.last_message?.created_at || a.created_at).getTime());
    setConvs(enriched);
    setLoading(false);
    } catch (e) {
      console.error('loadConvs failed:', e);
      setLoading(false);
    }
  }, [me]);

  useEffect(() => { loadConvs(); loadFriends(); }, [loadConvs, loadFriends]);

  // Handle incoming call accepted from global listener
  useEffect(() => {
    if (!me) return;
    const raw = sessionStorage.getItem('pendingCall');
    if (!raw) return;
    sessionStorage.removeItem('pendingCall');
    try {
      const { peerId, callType } = JSON.parse(raw);
      if (!peerId) return;
      // fetch caller profile and open chat
      supabase.from('profiles').select('*').eq('id', peerId).single().then(({ data: caller }) => {
        if (caller) void startChatByProfile(caller as Profile);
      });
      setCall({ active: true, type: callType === 'video' ? 'video' : 'audio', status: 'ringing', peerId });
      // auto-accept after component is fully mounted and chat loaded
      const timer = setTimeout(() => { void acceptCall(); }, 4000);
      return () => clearTimeout(timer);
    } catch { /* ignore */ }
  }, [me?.id]);

  useEffect(() => {
    const u = params.get('user');
    if (u && me) void startChatByUsername(u);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [params, me]);

  // Restore active conversation from URL on mount
  useEffect(() => {
    if (!me || convs.length === 0) return;
    const chatId = params.get('chat');
    if (chatId && !active) {
      const c = convs.find((x) => x.id === chatId);
      if (c) setActive(c);
    }
  }, [convs, me]);

  async function loadMessages(conv: Conversation) {
    const { data } = await supabase
      .from('messages')
      .select('*')
      .eq('conversation_id', conv.id)
      .order('created_at', { ascending: true });
    setMessages((data as Message[]) || []);
    await supabase
      .from('messages')
      .update({ read_at: new Date().toISOString() })
      .eq('conversation_id', conv.id)
      .neq('sender_id', me!.id)
      .is('read_at', null);
  }

  useEffect(() => {
    if (!active || !me) return;
    void loadMessages(active);
    const ch = supabase
      .channel(`conv_${active.id}`)
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'messages', filter: `conversation_id=eq.${active.id}` }, (payload) => {
        const msg = payload.new as Message;
        setMessages((m) => (m.find((x) => x.id === msg.id) ? m : [...m, msg]));
        if (msg.sender_id !== me.id) {
          void supabase.from('messages').update({ read_at: new Date().toISOString() }).eq('id', msg.id);
        }
        void loadConvs();
      })
      .subscribe();
    return () => { supabase.removeChannel(ch); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active?.id]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages.length]);

  function openConv(c: Conversation) {
    setActive(c);
    setSearchOpen(false);
    // Update URL to persist active conversation
    const url = new URL(window.location.href);
    url.searchParams.set('chat', c.id);
    url.searchParams.delete('user');
    window.history.replaceState({}, '', url.toString());
  }

  async function startChat(username: string) {
    if (!me) return;
    const { data: prof } = await supabase.from('profiles').select('*').eq('username', username).single();
    if (!prof) return alert('User not found');
    if (prof.id === me.id) return alert("You can't message yourself");
    await startChatByProfile(prof as Profile);
  }

  async function startChatByUsername(username: string) {
    await startChat(username);
  }

  async function startChatByProfile(p: Profile) {
    if (!me) return;
    const a = me.id < p.id ? me.id : p.id;
    const bId = me.id < p.id ? p.id : me.id;
    let { data: conv } = await supabase
      .from('conversations')
      .select('*')
      .eq('user_a', a)
      .eq('user_b', bId)
      .maybeSingle();
    if (!conv) {
      const { data: created, error } = await supabase
        .from('conversations')
        .insert({ user_a: a, user_b: bId })
        .select('*')
        .single();
      if (error) {
        setSendError(error.message);
        return;
      }
      conv = created;
    }
    setSearchOpen(false);
    setNewChatUser('');
    void loadConvs();
    if (conv) {
      setActive({ ...(conv as Conversation), other: p });
      const url = new URL(window.location.href);
      url.searchParams.set('chat', (conv as Conversation).id);
      url.searchParams.delete('user');
      window.history.replaceState({}, '', url.toString());
    }
  }

  async function send(e: React.FormEvent) {
    e.preventDefault();
    if (!text.trim() || !active || !me || sending) return;
    const body = text.trim();
    setText('');
    setSendError(null);
    setSending(true);
    const { data, error } = await supabase
      .from('messages')
      .insert({ conversation_id: active.id, sender_id: me.id, body })
      .select('*')
      .single();
    setSending(false);
    if (error) {
      setSendError(error.message);
      setText(body);
      return;
    }
    if (data) setMessages((m) => [...m, data as Message]);
    void loadConvs();
  }

  async function sendImage(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file || !active || !me) return;
    if (file.size > 5 * 1024 * 1024) return setSendError('Image max 5 MB');
    setUploadingImg(true);
    setSendError(null);
    const path = `messages/${active.id}/${Date.now()}-${file.name}`;
    const { error: upErr } = await supabase.storage.from('media').upload(path, file, { upsert: false });
    if (upErr) {
      setUploadingImg(false);
      setSendError('Upload failed: ' + upErr.message);
      if (fileRef.current) fileRef.current.value = '';
      return;
    }
    const { data: pub } = supabase.storage.from('media').getPublicUrl(path);
    const { data, error } = await supabase
      .from('messages')
      .insert({ conversation_id: active.id, sender_id: me.id, body: '', media_url: pub.publicUrl })
      .select('*')
      .single();
    setUploadingImg(false);
    if (error) setSendError(error.message);
    else if (data) setMessages((m) => [...m, data as Message]);
    if (fileRef.current) fileRef.current.value = '';
    void loadConvs();
  }

  /* ---------- CALL (WebRTC + Supabase Realtime signaling) ---------- */
  const RTC_CONFIG: RTCConfiguration = {
    iceServers: [
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'stun:global.stun.twilio.com:3478' },
      { urls: 'turn:openrelay.metered.ca:80', username: 'openrelayproject', credential: 'openrelayproject' },
      { urls: 'turn:openrelay.metered.ca:443', username: 'openrelayproject', credential: 'openrelayproject' },
      { urls: 'turn:openrelay.metered.ca:443?transport=tcp', username: 'openrelayproject', credential: 'openrelayproject' },
    ],
  };
  const pendingIceRef = useRef<RTCIceCandidateInit[]>([]);
  const remoteDescSetRef = useRef(false);
  const offerSentRef = useRef(false);
  const offerRetryTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const remoteAudioRef = useRef<HTMLAudioElement>(null);

  async function getMedia(video: boolean) {
    return navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      video: video ? { width: 640, height: 480 } : false,
    });
  }

  function playRemote() {
    const el = remoteAudioRef.current;
    if (el && remoteStream) {
      el.srcObject = remoteStream;
      void el.play().catch(() => { /* ignore autoplay block */ });
    }
    if (localVideoRef.current && localStream) localVideoRef.current.srcObject = localStream;
    if (remoteVideoRef.current && remoteStream) {
      remoteVideoRef.current.srcObject = remoteStream;
      void remoteVideoRef.current.play().catch(() => { /* ignore */ });
    }
  }

  useEffect(playRemote);

  async function flushPendingIce(pc: RTCPeerConnection) {
    const list = pendingIceRef.current.splice(0);
    for (const c of list) {
      try { await pc.addIceCandidate(new RTCIceCandidate(c)); } catch (e) { console.warn('flush ice', e); }
    }
  }

  async function handleRemoteSdp(pc: RTCPeerConnection, sdp: RTCSessionDescriptionInit) {
    await pc.setRemoteDescription(new RTCSessionDescription(sdp));
    remoteDescSetRef.current = true;
    await flushPendingIce(pc);
  }

  function wirePc(pc: RTCPeerConnection, myId: string, peerId: string) {
    pc.ontrack = (ev) => {
      console.log('[call] ontrack', ev.track.kind);
      const stream = ev.streams[0];
      setRemoteStream(stream);
      // try to play remote audio immediately
      const el = remoteAudioRef.current;
      if (el) {
        el.srcObject = stream;
        void el.play().catch((e) => console.warn('remote play blocked', e));
      }
    };
    pc.onicecandidate = (ev) => {
      if (ev.candidate && callChannelRef.current) {
        void callChannelRef.current.send({
          type: 'broadcast',
          event: 'ice',
          payload: { from: myId, to: peerId, candidate: ev.candidate.toJSON() },
        });
      }
    };
    pc.oniceconnectionstatechange = () => {
      console.log('[call] ice state', pc.iceConnectionState);
      if (pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed') {
        setCall((c) => (c.active ? { ...c, status: 'connected' } : c));
      } else if (pc.iceConnectionState === 'failed' || pc.iceConnectionState === 'disconnected') {
        setSendError('Call connection lost. Try again.');
      }
    };
    pc.onconnectionstatechange = () => {
      console.log('[call] conn state', pc.connectionState);
      if (pc.connectionState === 'connected') {
        setCall((c) => (c.active ? { ...c, status: 'connected' } : c));
      }
    };
  }

  function cleanupCall() {
    localStream?.getTracks().forEach((t) => t.stop());
    pcRef.current?.close();
    pcRef.current = null;
    setLocalStream(null);
    setRemoteStream(null);
    pendingIceRef.current = [];
    remoteDescSetRef.current = false;
    offerSentRef.current = false;
    if (offerRetryTimerRef.current) { clearInterval(offerRetryTimerRef.current); offerRetryTimerRef.current = null; }
    if (remoteAudioRef.current) remoteAudioRef.current.srcObject = null;
    if (callChannelRef.current) {
      void supabase.removeChannel(callChannelRef.current);
      callChannelRef.current = null;
    }
  }

  function rtcName(a: string, b: string) {
    return 'rtc_' + [a, b].sort().join('_');
  }

  async function startCall(type: 'audio' | 'video') {
    if (!active?.other || !me || call.active) return;
    const peerId = active.other.id;
    setCall({ active: true, type, status: 'calling', peerId });
    setSendError(null);
    pendingIceRef.current = [];
    remoteDescSetRef.current = false;

    try {
      const stream = await getMedia(type === 'video');
      setLocalStream(stream);

      const pc = new RTCPeerConnection(RTC_CONFIG);
      pcRef.current = pc;
      stream.getTracks().forEach((t) => pc.addTrack(t, stream));
      wirePc(pc, me.id, peerId);

      // join shared rtc channel first
      const ch = supabase.channel(rtcName(me.id, peerId));
      callChannelRef.current = ch;

      ch.on('broadcast', { event: 'ready' }, async ({ payload }) => {
        if (payload.to !== me.id) return;
        if (offerSentRef.current) return;
        offerSentRef.current = true;
        try {
          const offer = await pc.createOffer();
          await pc.setLocalDescription(offer);
          void ch.send({
            type: 'broadcast',
            event: 'offer',
            payload: { from: me.id, to: peerId, sdp: offer, callType: type },
          });
          console.log('[call] offer sent (on ready)');
        } catch (e) {
          console.error('offer on ready', e);
          offerSentRef.current = false;
        }
      });
      ch.on('broadcast', { event: 'answer' }, async ({ payload }) => {
        if (payload.to !== me.id) return;
        try {
          await handleRemoteSdp(pc, payload.sdp);
          setCall((c) => ({ ...c, status: 'connected' }));
          console.log('[call] answer applied');
        } catch (e) { console.error('answer error', e); }
      });
      ch.on('broadcast', { event: 'ice' }, async ({ payload }) => {
        if (payload.to !== me.id) return;
        if (!remoteDescSetRef.current) {
          pendingIceRef.current.push(payload.candidate);
          return;
        }
        try { await pc.addIceCandidate(new RTCIceCandidate(payload.candidate)); } catch (e) { console.warn('ice', e); }
      });
      ch.on('broadcast', { event: 'end' }, ({ payload }) => {
        if (payload.to !== me.id) return;
        setCall((c) => ({ ...c, status: 'ended', active: false }));
        cleanupCall();
      });
      ch.on('broadcast', { event: 'reject' }, ({ payload }) => {
        if (payload.to !== me.id) return;
        setCall((c) => ({ ...c, status: 'rejected', active: false }));
        cleanupCall();
      });
      await ch.subscribe();
      console.log('[call] caller rtc joined', rtcName(me.id, peerId));

      // notify callee on personal inbox (retry 8x every 2s)
      let tries = 0;
      const ringTimer = setInterval(() => {
        tries += 1;
        if (tries > 8 || !callRef.current.active || callRef.current.status === 'connected') {
          clearInterval(ringTimer);
          return;
        }
        const inbox2 = supabase.channel(`inbox_${peerId}`);
        void inbox2.subscribe();
        setTimeout(() => {
          void inbox2.send({
            type: 'broadcast',
            event: 'ring',
            payload: { from: me.id, to: peerId, callType: type },
          });
          setTimeout(() => { void supabase.removeChannel(inbox2); }, 400);
        }, 250);
      }, 2000);

      // offer retry: if no answer received within 6s, re-send offer
      if (offerRetryTimerRef.current) clearInterval(offerRetryTimerRef.current);
      offerRetryTimerRef.current = setInterval(() => {
        if (!callRef.current.active || callRef.current.status === 'connected' || remoteDescSetRef.current) {
          if (offerRetryTimerRef.current) clearInterval(offerRetryTimerRef.current);
          offerRetryTimerRef.current = null;
          return;
        }
        if (offerSentRef.current && pcRef.current) {
          // re-send the offer
          const pc = pcRef.current;
          void pc.createOffer().then(async (offer) => {
            await pc.setLocalDescription(offer);
            if (callChannelRef.current) {
              void callChannelRef.current.send({
                type: 'broadcast',
                event: 'offer',
                payload: { from: me.id, to: peerId, sdp: offer, callType: type },
              });
              console.log('[call] offer re-sent (retry)');
            }
          }).catch((e) => console.warn('offer retry error', e));
        }
      }, 6000);
    } catch (err) {
      console.error('startCall error', err);
      setSendError('Could not access mic/camera. Check permissions.');
      setCall({ active: false, type, status: 'ended', peerId: null });
      cleanupCall();
    }
  }

  async function acceptCall() {
    const cur = callRef.current;
    if (!me || !cur.peerId) return;
    const peerId = cur.peerId;
    const callType = cur.type;
    setSendError(null);
    pendingIceRef.current = [];
    remoteDescSetRef.current = false;
    offerSentRef.current = false;
    try {
      const stream = await getMedia(callType === 'video');
      setLocalStream(stream);

      const pc = new RTCPeerConnection(RTC_CONFIG);
      pcRef.current = pc;
      stream.getTracks().forEach((t) => pc.addTrack(t, stream));
      wirePc(pc, me.id, peerId);

      const ch = supabase.channel(rtcName(peerId, me.id));
      callChannelRef.current = ch;

      ch.on('broadcast', { event: 'offer' }, async ({ payload }) => {
        if (payload.to !== me.id) return;
        try {
          await handleRemoteSdp(pc, payload.sdp);
          const answer = await pc.createAnswer();
          await pc.setLocalDescription(answer);
          void ch.send({
            type: 'broadcast',
            event: 'answer',
            payload: { from: me.id, to: peerId, sdp: answer },
          });
          console.log('[call] answer sent');
        } catch (e) { console.error('offer error', e); }
      });
      ch.on('broadcast', { event: 'ice' }, async ({ payload }) => {
        if (payload.to !== me.id) return;
        if (!remoteDescSetRef.current) {
          pendingIceRef.current.push(payload.candidate);
          return;
        }
        try { await pc.addIceCandidate(new RTCIceCandidate(payload.candidate)); } catch (e) { console.warn('ice', e); }
      });
      ch.on('broadcast', { event: 'end' }, ({ payload }) => {
        if (payload.to !== me.id) return;
        setCall((c) => ({ ...c, status: 'ended', active: false }));
        cleanupCall();
      });
      await ch.subscribe();
      console.log('[call] callee rtc joined', rtcName(peerId, me.id));

      // tell caller we're ready — retry ready until offer arrives
      let readyTries = 0;
      const readyTimer = setInterval(() => {
        readyTries += 1;
        if (readyTries > 10 || remoteDescSetRef.current || !callRef.current.active) {
          clearInterval(readyTimer);
          return;
        }
        void ch.send({
          type: 'broadcast',
          event: 'ready',
          payload: { from: me.id, to: peerId },
        });
      }, 1000);
      // initial ready after subscription is established
      setTimeout(() => {
        void ch.send({ type: 'broadcast', event: 'ready', payload: { from: me.id, to: peerId } });
      }, 500);

      setCall((c) => ({ ...c, status: 'connecting' })); // wait for actual ice connected
    } catch (err) {
      console.error('acceptCall error', err);
      setSendError('Could not access mic/camera.');
      rejectCall();
    }
  }

  function endCall() {
    if (call.peerId) {
      const evt = call.status === 'connected' ? 'end' : 'cancel';
      if (callChannelRef.current) {
        void callChannelRef.current.send({
          type: 'broadcast',
          event: evt,
          payload: { from: me?.id, to: call.peerId },
        });
      } else {
        // notify via inbox
        const inbox = supabase.channel(`inbox_${call.peerId}`);
        void inbox.subscribe();
        setTimeout(() => {
          void inbox.send({ type: 'broadcast', event: evt, payload: { from: me?.id, to: call.peerId } });
          setTimeout(() => { void supabase.removeChannel(inbox); }, 400);
        }, 200);
      }
    }
    setCall((c) => ({ ...c, status: 'ended', active: false }));
    cleanupCall();
  }

  function rejectCall() {
    if (call.peerId && callChannelRef.current) {
      void callChannelRef.current.send({
        type: 'broadcast',
        event: 'reject',
        payload: { from: me?.id, to: call.peerId },
      });
    } else if (call.peerId) {
      // notify via inbox
      const inbox = supabase.channel(`inbox_${call.peerId}`);
      void inbox.subscribe();
      setTimeout(() => {
        void inbox.send({
          type: 'broadcast',
          event: 'reject',
          payload: { from: me?.id, to: call.peerId },
        });
        setTimeout(() => { void supabase.removeChannel(inbox); }, 500);
      }, 300);
    }
    setCall((c) => ({ ...c, status: 'rejected', active: false }));
    cleanupCall();
  }

  // Listen for call rejection on personal inbox (incoming ring handled globally)
  useEffect(() => {
    if (!me) return;
    const ch = supabase.channel(`inbox_${me.id}`);
    ch.on('broadcast', { event: 'reject' }, ({ payload }) => {
      if (payload.to !== me.id) return;
      if (callRef.current.status === 'calling' || callRef.current.status === 'ringing') {
        setCall((c) => ({ ...c, status: 'rejected', active: false }));
        cleanupCall();
      }
    });
    ch.on('broadcast', { event: 'cancel' }, ({ payload }) => {
      if (payload.to !== me.id) return;
      if (callRef.current.active) {
        setCall((c) => ({ ...c, status: 'ended', active: false }));
        cleanupCall();
      }
    });
    ch.on('broadcast', { event: 'missed' }, ({ payload }) => {
      if (payload.to !== me.id) return;
      if (callRef.current.status === 'calling') {
        setCall((c) => ({ ...c, status: 'missed', active: false }));
        cleanupCall();
      }
    });
    ch.subscribe();
    return () => { void supabase.removeChannel(ch); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [me?.id]);

  if (loading) return <div className="page"><Spinner /></div>;

  const other = active?.other;

  return (
    <div className="chat-layout">
      <div className="chat-list">
        <div style={{ padding: 12, borderBottom: '1px solid var(--border)' }}>
          <div className="row between" style={{ marginBottom: 8 }}>
            <b>Chats</b>
            <Button size="sm" onClick={() => setSearchOpen((v) => !v)}>✏️ New</Button>
          </div>
          {searchOpen && (
            <>
              <form onSubmit={(e) => { e.preventDefault(); if (newChatUser.trim()) void startChat(newChatUser.trim().toLowerCase()); }} className="row" style={{ gap: 6, marginBottom: 8 }}>
                <input
                  className="input"
                  placeholder="Type username…"
                  value={newChatUser}
                  onChange={(e) => setNewChatUser(e.target.value)}
                  style={{ borderRadius: 20, padding: '8px 12px' }}
                />
                <Button type="submit" size="sm">Go</Button>
              </form>
              <div className="muted" style={{ fontSize: '0.78rem', marginBottom: 4 }}>Or pick a friend:</div>
              <div style={{ maxHeight: 180, overflowY: 'auto' }}>
                {friends.length === 0 && <div className="muted" style={{ fontSize: '0.8rem', padding: 6 }}>No friends yet — type a username above.</div>}
                {friends.map((f) => (
                  <button
                    key={f.id}
                    className="row"
                    style={{ width: '100%', padding: '6px 4px', gap: 8, borderRadius: 6, textAlign: 'left' }}
                    onClick={() => void startChatByProfile(f)}
                  >
                    <Avatar url={f.avatar_url} name={f.display_name} size={28} />
                    <span style={{ fontSize: '0.85rem', fontWeight: 600 }}>{f.display_name}</span>
                    <span className="muted" style={{ fontSize: '0.75rem' }}>@{f.username}</span>
                  </button>
                ))}
              </div>
            </>
          )}
        </div>
        {convs.length === 0 && !searchOpen && (
          <div style={{ padding: 20, textAlign: 'center' }}>
            <div style={{ fontSize: '2rem', marginBottom: 8 }}>💬</div>
            <p className="muted" style={{ marginBottom: 12 }}>No chats yet.</p>
            <Button size="sm" onClick={() => setSearchOpen(true)}>Start a chat</Button>
          </div>
        )}
        {convs.map((c) => (
          <div
            key={c.id}
            className={`chat-item ${active?.id === c.id ? 'active' : ''}`}
            onClick={() => openConv(c)}
          >
            <div style={{ position: 'relative' }}>
              <Avatar url={c.other?.avatar_url} name={c.other?.display_name || '?'} size={48} />
              <span className="online-dot" />
            </div>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div className="row between">
                <b style={{ fontSize: '0.92rem' }}>{c.other?.display_name}</b>
                <span className="muted" style={{ fontSize: '0.72rem' }}>{c.last_message ? timeAgo(c.last_message.created_at) : ''}</span>
              </div>
              <div className="muted" style={{ fontSize: '0.82rem', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                {c.last_message
                  ? (c.last_message.sender_id === me?.id ? 'You: ' : '')
                    + (c.last_message.media_url && !c.last_message.body ? '📷 Photo' : c.last_message.body || '📎')
                  : 'Say hi!'}
              </div>
            </div>
            {(c.unread_count ?? 0) > 0 && <span className="badge" style={{ position: 'static' }}>{c.unread_count}</span>}
          </div>
        ))}
      </div>

      <div className="chat-window">
        {!active ? (
          <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
            <div className="empty">
              <div style={{ fontSize: '3rem' }}>💬</div>
              <p>Select a chat or start a new one</p>
            </div>
          </div>
        ) : (
          <>
            <div className="chat-header">
              <div className="row" style={{ gap: 10 }}>
                <button className="icon-btn" onClick={() => setActive(null)} aria-label="Back" style={{ display: 'none' }} id="mobile-back-btn">←</button>
                <div style={{ position: 'relative' }}>
                  <Avatar url={other?.avatar_url} name={other?.display_name || '?'} size={40} />
                  <span className="online-dot" />
                </div>
                <div>
                  <b>{other?.display_name}</b>
                  <div className="muted" style={{ fontSize: '0.75rem' }}>@{other?.username}</div>
                </div>
              </div>
              <div className="row" style={{ gap: 6 }}>
                <button className="icon-btn" title="Voice call" onClick={() => void startCall('audio')} disabled={call.active} aria-label="Voice call">📞</button>
                <button className="icon-btn" title="Video call" onClick={() => void startCall('video')} disabled={call.active} aria-label="Video call">🎥</button>
              </div>
            </div>

            <div className="chat-messages">
              {messages.map((m) => (
                <div key={m.id} className={`msg-row ${m.sender_id === me?.id ? 'me' : 'them'}`}>
                  {m.sender_id !== me?.id && <Avatar url={other?.avatar_url} name={other?.display_name || '?'} size={28} />}
                  <div className={`bubble ${m.sender_id === me?.id ? 'bubble-me' : 'bubble-them'}`}>
                    {m.media_url && (
                      <img
                        src={m.media_url}
                        alt=""
                        className="msg-image"
                        onClick={() => window.open(m.media_url!, '_blank')}
                      />
                    )}
                    {m.body && <div className="bubble-text">{m.body}</div>}
                    <div className="bubble-time">{timeAgo(m.created_at)}</div>
                  </div>
                </div>
              ))}
              <div ref={bottomRef} />
            </div>

            {sendError && <div className="error-text" style={{ padding: '4px 12px' }}>{sendError}</div>}

            <form onSubmit={send} className="chat-input-bar">
              <button
                type="button"
                className="icon-btn"
                title="Send photo"
                onClick={() => fileRef.current?.click()}
                disabled={uploadingImg}
                aria-label="Attach image"
              >
                {uploadingImg ? '⏳' : '📷'}
              </button>
              <input ref={fileRef} type="file" accept="image/*" hidden onChange={(e) => void sendImage(e)} />
              <input
                className="input"
                placeholder="Aa"
                value={text}
                onChange={(e) => setText(e.target.value)}
                disabled={sending || uploadingImg}
              />
              <Button type="submit" disabled={!text.trim() || sending}>{sending ? '…' : 'Send'}</Button>
            </form>
          </>
        )}
      </div>

      {/* CALL OVERLAY */}
      {call.active && (
        <div className="call-overlay">
          <div className="call-box">
            {call.status === 'ringing' ? (
              <>
                <Avatar url={other?.avatar_url} name={other?.display_name || '?'} size={80} />
                <h3>{other?.display_name}</h3>
                <p className="muted">Incoming {call.type} call…</p>
                <div className="row" style={{ gap: 16, marginTop: 16 }}>
                  <button className="call-btn accept" onClick={() => void acceptCall()} aria-label="Accept">✅</button>
                  <button className="call-btn reject" onClick={rejectCall} aria-label="Reject">❌</button>
                </div>
              </>
            ) : call.status === 'calling' ? (
              <>
                <Avatar url={other?.avatar_url} name={other?.display_name || '?'} size={80} />
                <h3>{other?.display_name}</h3>
                <p className="muted">Calling…</p>
                <button className="call-btn reject" style={{ marginTop: 16 }} onClick={endCall} aria-label="Cancel">📞</button>
              </>
            ) : (
              <>
                <audio ref={remoteAudioRef} autoPlay playsInline style={{ position: 'absolute', width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
                <audio ref={(el) => { if (el && localStream) el.srcObject = localStream; }} autoPlay muted style={{ display: 'none' }} />
                <div className="call-videos">
                  {call.type === 'video' ? (
                    <>
                      <video ref={remoteVideoRef} autoPlay playsInline className="remote-video" />
                      <video ref={localVideoRef} autoPlay playsInline muted className="local-video" />
                    </>
                  ) : (
                    <div className="audio-call">
                      <Avatar url={other?.avatar_url} name={other?.display_name || '?'} size={100} />
                      <h3 style={{ marginTop: 12 }}>{other?.display_name}</h3>
                      <p className="muted" style={{ marginTop: 4 }}>
                        {call.status === 'connected' ? '🔊 On call' : 'Connecting…'}
                      </p>
                    </div>
                  )}
                </div>
                <div className="row" style={{ gap: 16, marginTop: 12 }}>
                  <button className="call-btn reject" onClick={endCall} aria-label="End call">📞</button>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
