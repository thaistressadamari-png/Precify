
import React, { useState, useEffect } from 'react';
import { ArrowLeftIcon } from './icons/ArrowLeftIcon';
import { signInWithPopup, signInWithEmailAndPassword, sendPasswordResetEmail } from 'firebase/auth';
import { auth, googleProvider, db, getConfiguredTrialDays, getGooglePopupErrorMessage } from './firebase';
import { doc, getDoc, setDoc, Timestamp } from 'firebase/firestore';
import { GoogleIcon } from './icons/GoogleIcon';
import { trackEvent } from './utils';
import type { GlobalConfig } from '../types';

// L27a: normaliza o e-mail antes de chamar o Firebase.
export const normalizeEmail = (email: string): string => email.trim().toLowerCase();

// M22: mensagens específicas por causa do erro, em vez de um único
// "E-mail ou senha inválidos" para tudo.
const EMAIL_LOGIN_ERROR_MESSAGES: Record<string, string> = {
  'auth/invalid-credential': 'E-mail ou senha inválidos. Tente novamente.',
  'auth/wrong-password': 'E-mail ou senha inválidos. Tente novamente.',
  'auth/user-not-found': 'E-mail ou senha inválidos. Tente novamente.',
  'auth/invalid-email': 'O formato do e-mail digitado é inválido.',
  'auth/user-disabled': 'Esta conta foi desativada. Entre em contato com o suporte.',
  'auth/too-many-requests': 'Muitas tentativas de login. Aguarde alguns minutos e tente novamente.',
  'auth/network-request-failed': 'Falha de conexão. Verifique sua internet e tente novamente.',
};

export const getEmailLoginErrorMessage = (code: string | undefined): string =>
  (code && EMAIL_LOGIN_ERROR_MESSAGES[code]) || 'Ocorreu um erro ao entrar. Tente novamente.';

interface LoginPageProps {
  onNavigateToLanding: () => void;
  onNavigateToRegister: () => void;
  globalConfig: GlobalConfig;
}

export const LoginPage: React.FC<LoginPageProps> = ({ onNavigateToLanding, onNavigateToRegister, globalConfig }) => {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState('');
  const [info, setInfo] = useState('');
  const [loading, setLoading] = useState(false);
  const [googleLoading, setGoogleLoading] = useState(false);

  useEffect(() => {
    trackEvent('view_login_page');
  }, []);

  const handleEmailLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setInfo('');
    setLoading(true);
    trackEvent('submit_login_form', { method: 'email' });

    try {
        // L27a: e-mail normalizado antes de chamar o Firebase.
        await signInWithEmailAndPassword(auth, normalizeEmail(email), password);
    } catch (error: any) {
        setError(getEmailLoginErrorMessage(error?.code));
        console.error(error);
    } finally {
        setLoading(false);
    }
  };

  const handleGoogleSignIn = async () => {
    setError('');
    setInfo('');
    setGoogleLoading(true);
    trackEvent('submit_login_form', { method: 'google' });

    // M21: a autenticação e o acesso ao documento são etapas separadas — uma
    // falha no documento NÃO pode ser relatada como falha de login.
    let user;
    try {
      const result = await signInWithPopup(auth, googleProvider);
      user = result.user;
    } catch (error: any) {
      const popupError = getGooglePopupErrorMessage(error?.code);
      if (popupError) {
        setError(popupError);
      } else if (error?.code === 'auth/popup-closed-by-user' || error?.code === 'auth/cancelled-popup-request') {
        setError('Login com Google cancelado.');
      } else if (error?.code === 'auth/network-request-failed') {
        setError('Falha de conexão. Verifique sua internet e tente novamente.');
      } else {
        setError('Falha ao fazer login com o Google. Tente novamente.');
      }
      console.error('Google Sign-in error:', error);
      setGoogleLoading(false);
      return;
    }

    try {
      const userDocRef = doc(db, "users", user.uid);
      const userDocSnap = await getDoc(userDocRef);

      if (!userDocSnap.exists()) {
        // M18: o trial é calculado com o valor da config global lida agora do
        // Firestore, não com o padrão que pode ainda estar na prop.
        const trialDays = await getConfiguredTrialDays(globalConfig.trialDays);
        const trialEndDate = new Date(Date.now() + trialDays * 24 * 60 * 60 * 1000);
        const trialTimestamp = Timestamp.fromDate(trialEndDate);
        await setDoc(userDocRef, {
          name: user.displayName || 'Usuário Google',
          email: user.email,
          trialEndsAt: trialTimestamp,
          hasGivenFeedback: false,
          isSubscribed: false,
          role: 'user',
        });
      }
    } catch (error: any) {
      // O login com Google DEU CERTO; o que falhou foi ler/criar o documento
      // do usuário. O app tenta criar o documento de novo ao detectar o
      // login — por isso a mensagem pede só para recarregar a página.
      setError('Login com Google realizado, mas não foi possível preparar seus dados. Recarregue a página para continuar.');
      console.error('Google Sign-in document error:', error);
    } finally {
      setGoogleLoading(false);
    }
  };

  const handlePasswordReset = async () => {
    const normalizedEmail = normalizeEmail(email);
    if (!normalizedEmail) {
      setError('Por favor, digite seu e-mail para redefinir a senha.');
      return;
    }
    setError('');
    setInfo('');
    setLoading(true);
    try {
      await sendPasswordResetEmail(auth, normalizedEmail);
      // L27c: confirmação inline no lugar do alert() nativo.
      setInfo('Se o seu e-mail estiver cadastrado, você receberá um link para redefinir sua senha. Verifique sua caixa de entrada e spam.');
    } catch (error: any) {
      console.error('Password reset error:', error);
      if (error?.code === 'auth/invalid-email') {
        setError('O formato do e-mail digitado é inválido.');
      } else if (error?.code === 'auth/network-request-failed') {
        setError('Falha de conexão. Verifique sua internet e tente novamente.');
      } else {
        setError('Ocorreu um erro ao tentar redefinir a senha. Verifique o e-mail digitado.');
      }
    } finally {
      setLoading(false);
    }
  };


  const inputClasses = "block w-full px-3 py-3 bg-white text-brand-text dark:bg-gray-700 dark:text-gray-200 border border-rose-200 dark:border-gray-600 rounded-md shadow-sm focus:outline-none focus:ring-brand-secondary focus:border-brand-secondary";
  const labelClasses = "block text-sm font-medium text-brand-light-text dark:text-gray-400 mb-1";


  return (
    <div className="bg-rose-50 dark:bg-gray-900 min-h-screen flex items-center justify-center p-4 font-sans animate-fade-in">
      <div className="w-full max-w-md mx-auto">
        <div className="text-center mb-8">
            <h1 className="font-display text-6xl font-bold text-brand-primary">Precify</h1>
            <p className="text-brand-light-text dark:text-gray-400 mt-2">Sua confeitaria sob controle.</p>
        </div>
        <div className="bg-white/80 dark:bg-gray-800/80 backdrop-blur-sm p-8 rounded-2xl shadow-lg border border-rose-100 dark:border-gray-700 relative">
          <button onClick={onNavigateToLanding} className="absolute top-4 left-4 p-2 text-brand-light-text dark:text-gray-400 hover:text-brand-primary dark:hover:text-rose-300 transition-colors rounded-full hover:bg-rose-100 dark:hover:bg-gray-700">
            <ArrowLeftIcon className="w-5 h-5" />
          </button>
          <h2 className="text-2xl font-bold text-brand-text dark:text-rose-100 mb-2 text-center">Acessar Conta</h2>
          <p className="text-center text-brand-light-text dark:text-gray-400 mb-6">Entre com seus dados abaixo.</p>
          
          <div className="space-y-4">
            <button
              type="button"
              onClick={handleGoogleSignIn}
              disabled={loading || googleLoading}
              className="w-full flex items-center justify-center gap-3 py-3 px-4 border border-gray-300 dark:border-gray-500 rounded-lg shadow-sm text-sm font-bold text-brand-text dark:text-gray-200 bg-white dark:bg-gray-700 hover:bg-gray-50 dark:hover:bg-gray-600 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-brand-secondary transition-transform transform hover:scale-105 disabled:opacity-50"
            >
              <GoogleIcon />
              {googleLoading ? 'Aguarde...' : 'Continuar com Google'}
            </button>

            <div className="flex items-center">
              <div className="flex-grow border-t border-rose-200 dark:border-gray-600"></div>
              <span className="flex-shrink mx-4 text-sm text-brand-light-text dark:text-gray-400">OU</span>
              <div className="flex-grow border-t border-rose-200 dark:border-gray-600"></div>
            </div>

            <form onSubmit={handleEmailLogin} className="space-y-4">
              <div>
                <label htmlFor="email" className={labelClasses}>E-mail</label>
                <input
                  id="email"
                  name="email"
                  type="email"
                  autoComplete="email"
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  className={inputClasses}
                  placeholder="seu@email.com"
                />
              </div>

               <div>
                <div className="flex justify-between items-center">
                    <label htmlFor="password" className={labelClasses}>Senha</label>
                    <button
                        type="button"
                        onClick={handlePasswordReset}
                        disabled={loading || googleLoading}
                        className="text-xs font-semibold text-brand-primary hover:text-rose-700 dark:text-brand-secondary dark:hover:text-pink-400 focus:outline-none focus:underline disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                        Esqueceu a senha?
                    </button>
                </div>
                <div className="relative">
                  <input
                    id="password"
                    name="password"
                    type={showPassword ? 'text' : 'password'}
                    autoComplete="current-password"
                    required
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    className={inputClasses + " mt-0 pr-16"}
                    placeholder="Sua senha"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword(v => !v)}
                    className="absolute right-3 top-1/2 -translate-y-1/2 text-xs font-semibold text-brand-primary hover:text-rose-700 dark:text-brand-secondary dark:hover:text-pink-400 focus:outline-none focus:underline"
                  >
                    {showPassword ? 'Ocultar' : 'Mostrar'}
                  </button>
                </div>
              </div>

              {error && <p className="text-sm text-red-600 dark:text-red-400 text-center">{error}</p>}
              {info && <p className="text-sm text-green-600 dark:text-green-400 text-center">{info}</p>}

              <div>
                <button
                  type="submit"
                  disabled={loading || googleLoading}
                  className="w-full flex justify-center py-3 px-4 border border-transparent rounded-lg shadow-md text-sm font-bold text-white bg-brand-primary hover:bg-rose-700 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-rose-500 transition-transform transform hover:scale-105 disabled:bg-rose-300 disabled:cursor-not-allowed"
                >
                  {loading ? 'Entrando...' : 'Entrar com E-mail'}
                </button>
              </div>
            </form>
          </div>

           <div className="text-center mt-6">
              <p className="text-sm text-brand-light-text dark:text-gray-400">
                Não tem uma conta?{' '}
                <button onClick={onNavigateToRegister} className="font-semibold text-brand-primary hover:text-rose-700 dark:text-brand-secondary dark:hover:text-pink-400 focus:outline-none focus:underline">
                  Cadastre-se
                </button>
              </p>
            </div>
        </div>
      </div>
    </div>
  );
};
