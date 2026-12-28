import { useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { supabase } from '../../lib/supabase';
import { Input } from '../../components/ui/Form';
import { Button } from '../../components/ui/Button';
import { validateUsername, validatePassword } from '../../lib/utils';

export function LoginPage() {
  const nav = useNavigate();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    const emailTrimmed = email.trim();
    if (!emailTrimmed) return setError('Email is required');
    if (!emailTrimmed.includes('@') || emailTrimmed.indexOf('@') === 0 || emailTrimmed.indexOf('@') === emailTrimmed.length - 1) return setError('Please enter a valid email address');
    if (!password) return setError('Password is required');
    setLoading(true);
    try {
      const { error: err } = await supabase.auth.signInWithPassword({ email: emailTrimmed, password });
      if (err) {
        console.error('[AHR Hub] Login failed:', err.message);
        setError(err.message);
      } else {
        nav('/');
      }
    } catch (e) {
      console.error('[AHR Hub] Login network error:', e);
      setError('Unable to connect to the server. Please check your internet connection and try again.');
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="auth-page">
      <div className="auth-card">
        <div className="auth-logo">AHR Hub</div>
        <p className="auth-sub">Connect with friends and the world around you.</p>
        <form onSubmit={onSubmit} noValidate>
          <Input label="Email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} required autoComplete="email" />
          <Input label="Password" type="password" value={password} onChange={(e) => setPassword(e.target.value)} required autoComplete="current-password" />
          {error && <div className="error-text" style={{ marginBottom: 10 }}>{error}</div>}
          <Button type="submit" block size="lg" disabled={loading}>{loading ? 'Logging in…' : 'Log in'}</Button>
        </form>
        <p className="center muted" style={{ marginTop: 16 }}>
          New here? <Link to="/signup" style={{ color: 'var(--primary)', fontWeight: 600 }}>Create an account</Link>
        </p>
      </div>
    </div>
  );
}
