
import React, { useState, useEffect } from 'react';
import { auth, db, googleProvider, getConfiguredTrialDays, getGooglePopupErrorMessage } from './firebase';
import { createUserWithEmailAndPassword, updateProfile, signInWithPopup } from 'firebase/auth';
import { doc, setDoc, getDoc, Timestamp } from 'firebase/firestore';
import { GoogleIcon } from './icons/GoogleIcon';
import type { User, GlobalConfig } from '../types';
import { trackEvent } from './utils';

// L27a: normaliza o e-mail antes de chamar o Firebase.
export const normalizeEmail = (email: string): string => email.trim().toLowerCase();

// R16 (rodada 3): descarta o código do país (+55) quando o número vem com
// 12–13 dígitos começando com `55` — antes, o `slice(0, 11)` cortava o
// final do número e corrompia o telefone (ex.: "+55 11 99999-8888" virava
// "(55) 11999-9988"). DDD `55` não existe no Brasil, então não há ambiguidade.
const stripBrazilCountryCode = (digits: string): string =>
  (digits.length === 12 || digits.length === 13) && digits.startsWith('55') ? digits.slice(2) : digits;

// M19: máscara de telefone que trata fixo (10 dígitos) e celular (11 dígitos).
// Fixo: "(11) 3333-4444" (4+4). Celular: "(11) 99999-8888" (5+4). O hífen só
// vai após o 5º dígito quando há 11 dígitos; com 10 dígitos o agrupamento
// é 4+4 e nenhum dígito é perdido.
export const formatPhone = (value: string) => {
  const digits = stripBrazilCountryCode(value.replace(/\D/g, '')).slice(0, 11);
  if (digits.length <= 2) return digits.length > 0 ? `(${digits}` : '';
  if (digits.length <= 6) return `(${digits.slice(0, 2)}) ${digits.slice(2)}`;
  if (digits.length <= 10) return `(${digits.slice(0, 2)}) ${digits.slice(2, 6)}-${digits.slice(6)}`;
  return `(${digits.slice(0, 2)}) ${digits.slice(2, 7)}-${digits.slice(7)}`;
};

// Telefone válido: 10–11 dígitos (fixo com DDD ou celular) após remover a
// máscara e o código do país. "119" (3 dígitos) é rejeitado; "(11) 3333-4444"
// (10) e "(11) 99999-8888" (11) passam. Sequências de um dígito só
// ("0000000000", "9999999999") são rejeitadas. Também usado em Settings.tsx.
export const getPhoneDigits = (value: string): string => value.replace(/\D/g, '');
export const isValidPhone = (value: string): boolean => {
  const digits = stripBrazilCountryCode(getPhoneDigits(value));
  if (digits.length < 10 || digits.length > 11) return false;
  return !/^(\d)\1+$/.test(digits);
};

// R16: validação de formato de e-mail (mesmo padrão de `Settings.tsx`:
// rejeita também pontos duplos, ex.: "a..b@c.com").
export const isValidRegistrationEmail = (email: string): boolean => {
  const trimmed = email.trim();
  return !trimmed.includes('..') && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(trimmed);
};

export interface RegistrationFormInput {
  fullName: string;
  email: string;
  phone: string;
  password: string;
  confirmPassword: string;
}

/**
 * Valida os dados do cadastro antes de criar a conta. Retorna a mensagem de
 * erro ou null quando válido. O nome é validado após `trim()` (nome só com
 * espaços é rejeitado, mesmo padrão da validação de nome de ingrediente da
 * rodada 1) e o telefone precisa ter 10–11 dígitos.
 */
export const validateRegistrationFormInput = (formData: RegistrationFormInput): string | null => {
  if (!formData.fullName.trim()) {
    return 'Por favor, informe seu nome completo.';
  }
  if (!isValidRegistrationEmail(formData.email)) {
    return 'Informe um e-mail válido.';
  }
  if (!isValidPhone(formData.phone)) {
    return 'Informe um telefone válido com DDD (10 ou 11 dígitos).';
  }
  if (formData.password !== formData.confirmPassword) {
    return 'As senhas não coincidem.';
  }
  if (formData.password.length < 6) {
    return 'A senha deve ter pelo menos 6 caracteres.';
  }
  return null;
};

// M20: o setDoc pode falhar por instabilidade de rede — tenta até 3 vezes
// com espera crescente antes de desistir.
const setDocWithRetry = async (ref: Parameters<typeof setDoc>[0], data: Parameters<typeof setDoc>[1], attempts = 3): Promise<void> => {
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      await setDoc(ref, data);
      return;
    } catch (error) {
      lastError = error;
      if (attempt < attempts - 1) {
        await new Promise((resolve) => setTimeout(resolve, 500 * (attempt + 1)));
      }
    }
  }
  throw lastError;
};

interface RegistrationPageProps {
  onRegisterSuccess: (user: User) => void;
  onNavigateToLogin: () => void;
  globalConfig: GlobalConfig;
}

export const RegistrationPage: React.FC<RegistrationPageProps> = ({ onRegisterSuccess, onNavigateToLogin, globalConfig }) => {
  const [formData, setFormData] = useState({
    fullName: '',
    phone: '',
    email: '',
    password: '',
    confirmPassword: '',
  });
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [googleLoading, setGoogleLoading] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);

  useEffect(() => {
    trackEvent('view_register_page');
  }, []);

  const handleInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const { name, value } = e.target;
    let formattedValue = value;
    if (name === 'phone') {
      formattedValue = formatPhone(value);
    }
    setFormData(prev => ({ ...prev, [name]: formattedValue }));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');

    const validationError = validateRegistrationFormInput(formData);
    if (validationError) {
        setError(validationError);
        return;
    }

    setLoading(true);
    trackEvent('submit_registration_form', { method: 'email' });

    // L27a: e-mail normalizado antes de chamar o Firebase.
    const normalizedEmail = normalizeEmail(formData.email);
    const fullName = formData.fullName.trim();

    // Passo 1: criar a conta no Auth. Se falhar aqui, nada foi criado.
    let user;
    try {
        const userCredential = await createUserWithEmailAndPassword(auth, normalizedEmail, formData.password);
        user = userCredential.user;
    } catch (error: any) {
        if (error.code === 'auth/email-already-in-use') {
            setError('Este e-mail já está em uso. Tente fazer login.');
        } else if (error.code === 'auth/invalid-email') {
            setError('O formato do e-mail digitado é inválido.');
        } else if (error.code === 'auth/network-request-failed') {
            setError('Falha de conexão. Verifique sua internet e tente novamente.');
        } else {
            setError('Ocorreu um erro ao criar a conta. Tente novamente.');
        }
        console.error(error);
        setLoading(false);
        return;
    }

    // Passo 2: completar o cadastro (perfil + documento). Se falhar aqui, a
    // conta Auth JÁ existe — por isso o setDoc tem retry e, se falhar de vez,
    // a conta é desfeita para a próxima tentativa não cair em
    // "e-mail já em uso" sem o telefone (M20).
    try {
        await updateProfile(user, {
            displayName: fullName,
        });

        // M18: o trial é calculado com o valor da config global lida agora do
        // Firestore, não com o padrão que pode ainda estar na prop.
        const trialDays = await getConfiguredTrialDays(globalConfig.trialDays);
        const trialEndDate = new Date(Date.now() + trialDays * 24 * 60 * 60 * 1000);
        const trialTimestamp = Timestamp.fromDate(trialEndDate);

        const userData = {
            name: fullName,
            email: user.email,
            phone: formData.phone,
            trialEndsAt: trialTimestamp,
            hasGivenFeedback: false,
            isSubscribed: false,
            role: 'user',
        };
        await setDocWithRetry(doc(db, "users", user.uid), userData);

        const fullUser: User = {
            id: user.uid,
            name: fullName,
            email: user.email!,
            phone: formData.phone,
            trialEndsAt: trialTimestamp,
            hasGivenFeedback: false,
            isSubscribed: false,
            role: 'user',
        };
        onRegisterSuccess(fullUser);
    } catch (error: any) {
        console.error('Registration completion error:', error);
        // Desfaz a conta Auth (login recém-criado permite a exclusão) para
        // não deixar um cadastro pela metade.
        let rolledBack = false;
        try {
            await user.delete();
            rolledBack = true;
        } catch (deleteError) {
            console.error('Failed to roll back Auth user after failed registration:', deleteError);
        }
        if (rolledBack) {
            setError('Não foi possível concluir o cadastro. Por favor, tente novamente.');
        } else {
            setError('O cadastro não foi concluído e não foi possível desfazer a conta criada. Tente fazer login com este e-mail — seus dados serão completados — ou entre em contato com o suporte.');
        }
    } finally {
        setLoading(false);
    }
  };

  const handleGoogleSignUp = async () => {
    setError('');
    setGoogleLoading(true);
    trackEvent('submit_registration_form', { method: 'google' });

    // A autenticação e o acesso ao documento são etapas separadas: uma falha
    // no documento não pode ser relatada como falha de cadastro.
    let user;
    try {
      const result = await signInWithPopup(auth, googleProvider);
      user = result.user;
    } catch (error: any) {
      const popupError = getGooglePopupErrorMessage(error?.code);
      if (popupError) {
        setError(popupError);
      } else if (error?.code === 'auth/popup-closed-by-user' || error?.code === 'auth/cancelled-popup-request') {
        setError('Cadastro com Google cancelado.');
      } else if (error?.code === 'auth/network-request-failed') {
        setError('Falha de conexão. Verifique sua internet e tente novamente.');
      } else {
        setError('Falha ao se cadastrar com o Google. Tente novamente.');
      }
      console.error('Google Sign-up error:', error);
      setGoogleLoading(false);
      return;
    }

    try {
      const userDocRef = doc(db, "users", user.uid);
      const userDocSnap = await getDoc(userDocRef);

      let appUser: User;

      if (userDocSnap.exists()) {
        const userData = userDocSnap.data();
         appUser = {
            id: user.uid,
            email: user.email!,
            name: userData.name,
            phone: userData.phone,
            trialEndsAt: userData.trialEndsAt,
            hasGivenFeedback: userData.hasGivenFeedback,
            isSubscribed: userData.isSubscribed,
            paymentConfirmationClicked: userData.paymentConfirmationClicked,
        };
      } else {
        // M18: trial calculado com a config global lida agora do Firestore.
        const trialDays = await getConfiguredTrialDays(globalConfig.trialDays);
        const trialEndDate = new Date(Date.now() + trialDays * 24 * 60 * 60 * 1000);
        const trialTimestamp = Timestamp.fromDate(trialEndDate);

        const newUserDoc = {
          name: user.displayName || 'Usuário Google',
          email: user.email,
          trialEndsAt: trialTimestamp,
          hasGivenFeedback: false,
          isSubscribed: false,
          role: 'user',
        };
        // M20: retry no setDoc. Não há rollback aqui: a conta Google já
        // existe fora do app e o login seguinte recria o documento.
        await setDocWithRetry(userDocRef, newUserDoc);

        appUser = {
            id: user.uid,
            email: user.email!,
            name: newUserDoc.name,
            trialEndsAt: trialTimestamp,
            hasGivenFeedback: false,
            isSubscribed: false,
            role: 'user',
        };
      }
      onRegisterSuccess(appUser);

    } catch (error: any) {
      // O login com Google DEU CERTO; falhou a leitura/criação do documento.
      // O app tenta criar o documento de novo no próximo login.
      setError('Cadastro com Google realizado, mas não foi possível salvar seus dados. Tente fazer login novamente.');
      console.error('Google Sign-up document error:', error);
    } finally {
      setGoogleLoading(false);
    }
  };

  const inputClasses = "mt-1 block w-full px-3 py-3 bg-white text-brand-text dark:bg-gray-700 dark:text-gray-200 border border-rose-200 dark:border-gray-600 rounded-md shadow-sm focus:outline-none focus:ring-brand-secondary focus:border-brand-secondary";

  return (
    <div className="bg-rose-50 dark:bg-gray-900 min-h-screen flex items-center justify-center p-4 font-sans animate-fade-in">
      <div className="w-full max-w-md mx-auto">
        <div className="text-center mb-8">
            <h1 className="font-display text-6xl font-bold text-brand-primary">Precify</h1>
            <p className="text-brand-light-text dark:text-gray-400 mt-2">Sua confeitaria sob controle.</p>
        </div>
        <div className="bg-white/80 dark:bg-gray-800/80 backdrop-blur-sm p-8 rounded-2xl shadow-lg border border-rose-100 dark:border-gray-700">
          <h2 className="text-2xl font-bold text-brand-text dark:text-rose-100 mb-2 text-center">Crie sua Conta</h2>
          <p className="text-center text-brand-light-text dark:text-gray-400 mb-6">É rápido, fácil e seguro.</p>
          
          <div className="space-y-4">
            <button
              type="button"
              onClick={handleGoogleSignUp}
              disabled={loading || googleLoading}
              className="w-full flex items-center justify-center gap-3 py-3 px-4 border border-gray-300 dark:border-gray-500 rounded-lg shadow-sm text-sm font-bold text-brand-text dark:text-gray-200 bg-white dark:bg-gray-700 hover:bg-gray-50 dark:hover:bg-gray-600 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-brand-secondary transition-transform transform hover:scale-105 disabled:opacity-50"
            >
              <GoogleIcon />
              {googleLoading ? 'Aguarde...' : 'Cadastrar com Google'}
            </button>

            <div className="flex items-center">
              <div className="flex-grow border-t border-rose-200 dark:border-gray-600"></div>
              <span className="flex-shrink mx-4 text-sm text-brand-light-text dark:text-gray-400">OU</span>
              <div className="flex-grow border-t border-rose-200 dark:border-gray-600"></div>
            </div>
            
            <form onSubmit={handleSubmit} className="space-y-4">
              <input type="text" name="fullName" value={formData.fullName} onChange={handleInputChange} placeholder="Nome Completo" required className={inputClasses} />
              <input type="tel" name="phone" value={formData.phone} onChange={handleInputChange} placeholder="Telefone de Contato" required className={inputClasses} />
              <input type="email" name="email" value={formData.email} onChange={handleInputChange} placeholder="E-mail" required autoComplete="email" className={inputClasses} />
              <div className="relative">
                <input type={showPassword ? 'text' : 'password'} name="password" value={formData.password} onChange={handleInputChange} placeholder="Senha (mínimo 6 caracteres)" required className={inputClasses + " pr-16"} autoComplete="new-password" />
                <button
                  type="button"
                  onClick={() => setShowPassword(v => !v)}
                  className="absolute right-3 top-1/2 -translate-y-1/2 text-xs font-semibold text-brand-primary hover:text-rose-700 dark:text-brand-secondary dark:hover:text-pink-400 focus:outline-none focus:underline"
                >
                  {showPassword ? 'Ocultar' : 'Mostrar'}
                </button>
              </div>
              <div className="relative">
                <input type={showConfirmPassword ? 'text' : 'password'} name="confirmPassword" value={formData.confirmPassword} onChange={handleInputChange} placeholder="Confirmar Senha" required className={inputClasses + " pr-16"} autoComplete="new-password" />
                <button
                  type="button"
                  onClick={() => setShowConfirmPassword(v => !v)}
                  className="absolute right-3 top-1/2 -translate-y-1/2 text-xs font-semibold text-brand-primary hover:text-rose-700 dark:text-brand-secondary dark:hover:text-pink-400 focus:outline-none focus:underline"
                >
                  {showConfirmPassword ? 'Ocultar' : 'Mostrar'}
                </button>
              </div>
              
              {error && <p className="text-sm text-red-600 dark:text-red-400 text-center">{error}</p>}

              <div>
                <button
                  type="submit"
                  disabled={loading || googleLoading}
                  className="w-full flex justify-center py-3 px-4 border border-transparent rounded-lg shadow-md text-sm font-bold text-white bg-brand-primary hover:bg-rose-700 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-rose-500 transition-transform transform hover:scale-105 disabled:bg-rose-300 disabled:cursor-not-allowed"
                >
                  {loading ? 'Criando...' : 'Criar Conta'}
                </button>
              </div>
            </form>
          </div>

           <div className="text-center mt-6">
              <p className="text-sm text-brand-light-text dark:text-gray-400">
                Já tem uma conta?{' '}
                <button onClick={onNavigateToLogin} className="font-semibold text-brand-primary hover:text-rose-700 dark:text-brand-secondary dark:hover:text-pink-400 focus:outline-none focus:underline">
                  Faça login
                </button>
              </p>
            </div>
        </div>
      </div>
    </div>
  );
};
