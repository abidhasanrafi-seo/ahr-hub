import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';
import { supabase } from '../lib/supabase';
import type { Profile } from '../lib/types';
import { Avatar } from './ui/Avatar';

export function GlobalCallListener() {
  const { profile: me } = useAuth();
  const nav = useNavigate();
  const [incoming, setIncoming] = useState<{ from: string; callType: 'audio' | 'video'; caller?: Profile } | null>(null);

  useEffect(() => {
    if (!me) return;
    const ch = supabase.channel(`inbox_${me.id}`);
    ch.on('broadcast', { event: 'ring' }, async ({ payload }) => {
      if (payload.to !== me.id) return;
      if (incoming) return; // already showing incoming
      const { data: caller } = await supabase.from('profiles').select('*').eq('id', payload.from).single();
      setIncoming({ from: payload.from, callType: payload.callType === 'video' ? 'video' : 'audio', caller: caller as Profile });
    });
    ch.subscribe();
    return () => { void supabase.removeChannel(ch); };
  }, [me?.id]);

  if (!incoming) return null;

  const caller = incoming.caller;
  const name = caller?.display_name || 'Someone';

  function accept() {
    sessionStorage.setItem('pendingCall', JSON.stringify({ peerId: incoming!.from, callType: incoming!.callType }));
    setIncoming(null);
    nav('/messages');
  }

  function reject() {
    // notify caller
    const inbox = supabase.channel(`inbox_${incoming!.from}`);
    void inbox.subscribe();
    setTimeout(() => {
      void inbox.send({ type: 'broadcast', event: 'reject', payload: { from: me!.id, to: incoming!.from } });
      setTimeout(() => { void supabase.removeChannel(inbox); }, 400);
    }, 200);
    setIncoming(null);
  }

  return (
    <div className="call-overlay">
      <div className="call-box">
        <Avatar url={caller?.avatar_url} name={name} size={80} />
        <h2 style={{ margin: '12px 0 4px' }}>{name}</h2>
        <p className="muted">Incoming {incoming.callType === 'video' ? 'video' : 'audio'} call…</p>
        <div style={{ display: 'flex', gap: 16, marginTop: 20, justifyContent: 'center' }}>
          <button className="call-btn reject" onClick={reject} aria-label="Reject">✕</button>
          <button className="call-btn accept" onClick={accept} aria-label="Accept">✓</button>
        </div>
      </div>
    </div>
  );
}
