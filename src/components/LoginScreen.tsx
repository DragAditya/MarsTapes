import { useState } from 'react';
import { Receipt, Loader2 } from 'lucide-react';
import { useApp } from '@/store/AppContext';
import { useServer } from '@/store/ServerContext';
import { ApiError } from '@/lib/api';

/** Shown instead of the app when the server says nobody is signed in. */
export function LoginScreen() {
  const { state } = useApp();
  const { login, continueOffline } = useServer();
  const color = state.settings.general.primaryColor;
  const companyName = state.settings.company.name || 'Pro Receipt';
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await login(email.trim(), password);
      setPassword('');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Sign-in failed. Try again.');
    } finally {
      setBusy(false);
    }
  };

  const shell = (body: React.ReactNode) => (
    <div className="fixed inset-0 z-[210] bg-white flex flex-col items-center justify-center p-6">
      <div className="w-16 h-16 rounded-2xl flex items-center justify-center mb-6" style={{ backgroundColor: color + '15' }}>
        <Receipt className="w-8 h-8" style={{ color }} />
      </div>
      <h2 className="text-xl font-bold text-gray-900 mb-1">{companyName}</h2>
      {body}
    </div>
  );

  return shell(
    <form onSubmit={submit} className="w-full max-w-xs mt-1" noValidate>
      <p className="text-sm text-gray-500 mb-6 text-center">Sign in to see your receipts and payments</p>

      <label htmlFor="login-email" className="block text-xs font-medium text-gray-600 mb-1.5">Email</label>
      <input
        id="login-email"
        type="email"
        autoComplete="username"
        required
        maxLength={254}
        value={email}
        onChange={e => setEmail(e.target.value)}
        className="w-full h-10 px-3 mb-4 border border-gray-200 rounded-lg text-sm text-gray-800 focus:outline-none focus:ring-2"
        style={{ ['--tw-ring-color' as string]: color + '40' }}
      />

      <label htmlFor="login-password" className="block text-xs font-medium text-gray-600 mb-1.5">Password</label>
      <input
        id="login-password"
        type="password"
        autoComplete="current-password"
        required
        maxLength={200}
        value={password}
        onChange={e => setPassword(e.target.value)}
        className="w-full h-10 px-3 border border-gray-200 rounded-lg text-sm text-gray-800 focus:outline-none focus:ring-2"
        style={{ ['--tw-ring-color' as string]: color + '40' }}
      />

      {error && <p role="alert" className="text-sm text-red-600 mt-3">{error}</p>}

      <button
        type="submit"
        disabled={busy || !email || !password}
        className="w-full h-11 mt-5 text-sm font-medium text-white rounded-lg transition-opacity hover:opacity-90 disabled:opacity-50 flex items-center justify-center gap-2"
        style={{ backgroundColor: color }}
      >
        {busy && <Loader2 className="w-4 h-4 animate-spin" />}
        Sign in
      </button>
      <button type="button" onClick={continueOffline} className="w-full h-10 mt-2 text-xs text-gray-500 hover:text-gray-700">
        Work offline on this device
      </button>
    </form>,
  );
}
