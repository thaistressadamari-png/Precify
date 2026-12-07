import React, { useState, useEffect } from 'react';
import type { AppSettings, User } from '../types';
import { auth } from './firebase';
import { updateProfile, sendPasswordResetEmail, EmailAuthProvider, reauthenticateWithCredential, verifyBeforeUpdateEmail } from 'firebase/auth';
import { safeParseFloat } from './utils';
import { formatPhone, isValidPhone } from './RegistrationPage';

interface SettingsProps {
  settings: AppSettings;
  onUpdateSettings: (settings: AppSettings) => void;
  user: User;
  onUserUpdate: (updatedData: Partial<User>) => Promise<void>;
}

const inputFieldClasses = "mt-1 block w-full px-3 py-2 bg-white dark:bg-gray-700 dark:text-gray-200 border border-rose-200 dark:border-gray-600 rounded-md shadow-sm focus:outline-none focus:ring-brand-secondary focus:border-brand-secondary disabled:bg-gray-100 dark:disabled:bg-gray-600 disabled:cursor-not-allowed";
const buttonClasses = "bg-brand-primary hover:bg-rose-700 text-white font-bold py-2 px-4 rounded-lg shadow-md transition-transform transform hover:scale-105 disabled:bg-rose-300 disabled:cursor-not-allowed";

// L27b: validação de e-mail por regex (antes era só `includes('@')`).
// R16 (rodada 3): pontos duplos são rejeitados ("a..b@c.com" não passa).
export const isValidEmail = (email: string): boolean => {
  const trimmed = email.trim();
  return !trimmed.includes('..') && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(trimmed);
};

export const normalizeEmail = (email: string): string => email.trim().toLowerCase();

// M14: converte o texto digitado em número válido. Delega para o
// `safeParseFloat` de utils.ts (mesmo parsing pt-BR corrigido na rodada 1):
// aceita milhar ("1.000" -> 1000) e decimal com vírgula ("1.250,00" ->
// 1250; "1,5" -> 1,5). Devolve null quando o campo está vazio ou inválido —
// nunca 0 — para que apagar o campo não zere o valor salvo. Valores
// negativos são devolvidos como estão; quem chama decide rejeitá-los.
export const parseSettingsNumber = (value: string): number | null => {
  const trimmed = value.trim();
  if (trimmed === '') return null;
  const num = safeParseFloat(trimmed);
  if (num === 0) {
    // safeParseFloat devolve 0 tanto para "0" quanto para texto inválido
    // ("abc" etc.) — só um zero digitado de fato é um zero válido.
    return /^[-+]?0*([.,]0*)?$/.test(trimmed) ? 0 : null;
  }
  return Number.isFinite(num) ? num : null;
};

// Campos numéricos cobertos pela validação M14. O campo
// `ingredientOutdatedDays` NÃO entra aqui: ele pertence ao PR #4.
const NUMERIC_SETTING_FIELDS = ['laborCostPerHour', 'kwhPrice', 'gasCanisterPrice', 'taxPercentage'] as const;
type NumericSettingField = (typeof NUMERIC_SETTING_FIELDS)[number];

interface PasswordPromptModalProps {
  isOpen: boolean;
  onClose: () => void;
  onConfirm: (password: string) => void;
  loading: boolean;
  /** Mensagem de erro exibida DENTRO do modal (o modal não fecha no erro). */
  error?: string;
}

const PasswordPromptModal: React.FC<PasswordPromptModalProps> = ({ isOpen, onClose, onConfirm, loading, error }) => {
  const [password, setPassword] = useState('');

  if (!isOpen) return null;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (password) {
      onConfirm(password);
    }
  };

  return (
    <div className="fixed inset-0 bg-black/30 backdrop-blur-sm flex items-center justify-center p-4 animate-fade-in z-50">
      <form onSubmit={handleSubmit} className="bg-white dark:bg-gray-800 rounded-2xl shadow-xl w-full max-w-sm p-6 text-center">
        <h2 className="font-display text-xl text-brand-text dark:text-rose-100 mb-2">Confirme sua identidade</h2>
        <p className="text-brand-light-text dark:text-gray-400 mb-4 text-sm">Por segurança, por favor, insira sua senha atual para continuar.</p>
        <input
          type="password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          className={inputFieldClasses}
          placeholder="Sua senha"
          autoFocus
          required
        />
        {error && <p className="text-sm text-red-600 dark:text-red-400 mt-3">{error}</p>}
        <div className="flex justify-center gap-4 mt-6">
          <button type="button" onClick={onClose} disabled={loading} className="bg-gray-200 hover:bg-gray-300 dark:bg-gray-700 dark:hover:bg-gray-600 text-gray-800 dark:text-gray-200 font-bold py-2 px-6 rounded-lg shadow-md transition-transform transform hover:scale-105">
            Cancelar
          </button>
          <button type="submit" disabled={loading} className={buttonClasses}>
            {loading ? 'Confirmando...' : 'Confirmar'}
          </button>
        </div>
      </form>
    </div>
  );
};


export const Settings: React.FC<SettingsProps> = ({ settings, onUpdateSettings, user, onUserUpdate }) => {
  const [name, setName] = useState(user.name);
  const [newEmail, setNewEmail] = useState('');
  const [showPasswordPrompt, setShowPasswordPrompt] = useState(false);
  
  const [nameLoading, setNameLoading] = useState(false);
  const [emailLoading, setEmailLoading] = useState(false);
  const [passwordLoading, setPasswordLoading] = useState(false);

  // Mensagens inline da conta (nome, telefone, e-mail, senha) no mesmo
  // padrão do LoginPage: estado local + banner na tela, sem alert() nativo.
  const [accountError, setAccountError] = useState('');
  const [accountInfo, setAccountInfo] = useState('');
  // Erro da troca de e-mail, exibido DENTRO do modal de senha: o modal
  // permanece aberto no erro para não obrigar a redigitar o e-mail.
  const [emailChangeError, setEmailChangeError] = useState('');
  const [phone, setPhone] = useState(user.phone ?? '');
  const [phoneLoading, setPhoneLoading] = useState(false);

  // M14: os campos numéricos usam rascunho local (string) em vez de salvar a
  // cada tecla. Assim, apagar o campo não salva 0, valores negativos não são
  // salvos e a vírgula decimal ("1,20") não zera o valor. O valor só vai
  // para as configurações quando é um número válido >= 0; ao sair do campo
  // com texto vazio/inválido/negativo, o valor anterior é restaurado.
  const [numericDrafts, setNumericDrafts] = useState<Record<NumericSettingField, string>>({
    laborCostPerHour: String(settings.laborCostPerHour ?? ''),
    kwhPrice: String(settings.kwhPrice ?? ''),
    gasCanisterPrice: String(settings.gasCanisterPrice ?? ''),
    taxPercentage: String(settings.taxPercentage ?? ''),
  });
  const [focusedNumericField, setFocusedNumericField] = useState<NumericSettingField | null>(null);
  const [numericError, setNumericError] = useState('');

  // Sincroniza o rascunho quando o valor salvo muda por fora (ex: recarrega
  // dos dados), sem atrapalhar o campo que está sendo editado no momento.
  useEffect(() => {
    setNumericDrafts((prev) => {
      const next = { ...prev };
      let changed = false;
      for (const key of NUMERIC_SETTING_FIELDS) {
        if (key === focusedNumericField) continue;
        const saved = String(settings[key] ?? '');
        if (next[key] !== saved) {
          next[key] = saved;
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [settings, focusedNumericField]);

  const handleNumericInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const { name, value } = e.target;
    const field = name as NumericSettingField;
    setNumericDrafts((prev) => ({ ...prev, [field]: value }));
    setNumericError('');
    const parsed = parseSettingsNumber(value);
    if (parsed === null) return;
    if (parsed < 0) return;
    // R16: imposto acima de 100% não faz sentido — rejeita com erro embutido
    // e mantém o valor anterior (o rascunho é restaurado no blur).
    if (field === 'taxPercentage' && parsed > 100) {
      setNumericError('O imposto não pode ser maior que 100% — o valor anterior foi mantido.');
      return;
    }
    onUpdateSettings({ ...settings, [name]: parsed });
  };

  const handleNumericInputBlur = (e: React.FocusEvent<HTMLInputElement>) => {
    const { name, value } = e.target;
    const field = name as NumericSettingField;
    setFocusedNumericField(null);
    const parsed = parseSettingsNumber(value);
    if (parsed === null || parsed < 0 || (field === 'taxPercentage' && parsed > 100)) {
      // Valor vazio, inválido, negativo ou imposto > 100%: não salva e restaura o anterior.
      setNumericDrafts((prev) => ({ ...prev, [field]: String(settings[field] ?? '') }));
      if (value.trim() !== '') {
        setNumericError(field === 'taxPercentage' && parsed !== null && parsed > 100
          ? 'O imposto não pode ser maior que 100% — o valor anterior foi restaurado.'
          : 'Valor inválido ou negativo não foi salvo — o valor anterior foi restaurado.');
      }
    }
  };

  const isEmailPasswordUser = auth.currentUser?.providerData.some(
    (provider) => provider.providerId === 'password'
  );

  useEffect(() => {
    setName(user.name);
  }, [user.name]);

  useEffect(() => {
    setPhone(user.phone ?? '');
  }, [user.phone]);

  const handleSaveName = async () => {
    if (!auth.currentUser || name.trim() === '' || name.trim() === user.name) return;
    setAccountError('');
    setAccountInfo('');
    setNameLoading(true);
    try {
        // Primeiro o documento (onUserUpdate/updateDoc) e só depois o perfil
        // do Auth: se o updateDoc falhar, nada muda em lugar nenhum (antes,
        // o Auth ficava com o nome novo e o documento com o antigo, e o nome
        // voltava ao antigo no próximo login). O sucesso só é confirmado
        // após os dois passos.
        await onUserUpdate({ name: name.trim() });
        await updateProfile(auth.currentUser, { displayName: name.trim() });
        setAccountInfo('Nome atualizado com sucesso!');
    } catch (error) {
        setAccountError('Ocorreu um erro ao atualizar o nome.');
        console.error("Error updating name:", error);
    } finally {
        setNameLoading(false);
    }
  };

  const handleSavePhone = async () => {
    setAccountError('');
    setAccountInfo('');
    if (!isValidPhone(phone)) {
      setAccountError('Informe um telefone válido com DDD (10 ou 11 dígitos).');
      return;
    }
    setPhoneLoading(true);
    try {
        await onUserUpdate({ phone });
        setAccountInfo('Telefone atualizado com sucesso!');
    } catch (error) {
        setAccountError('Ocorreu um erro ao atualizar o telefone.');
        console.error("Error updating phone:", error);
    } finally {
        setPhoneLoading(false);
    }
  };

  const handlePasswordReset = async () => {
    if (!user.email || !isEmailPasswordUser) return;
    setAccountError('');
    setAccountInfo('');
    setPasswordLoading(true);
    try {
      await sendPasswordResetEmail(auth, user.email);
      setAccountInfo('Um e-mail para redefinição de senha foi enviado para seu endereço. Verifique sua caixa de entrada e spam.');
    } catch (error) {
      setAccountError('Ocorreu um erro ao enviar o e-mail de redefinição.');
      console.error("Error sending password reset email:", error);
    } finally {
        setPasswordLoading(false);
    }
  };

  const handleInitiateEmailChange = (e: React.FormEvent) => {
    e.preventDefault();
    if (!isEmailPasswordUser) return;
    // L27b: validação por regex (antes era só `includes('@')`) e normalização.
    const normalized = normalizeEmail(newEmail);
    if (normalized && isValidEmail(normalized) && normalized !== user.email) {
      setAccountError('');
      setAccountInfo('');
      setEmailChangeError('');
      setNewEmail(normalized);
      setShowPasswordPrompt(true);
    } else {
      setAccountError("Por favor, insira um e-mail válido e diferente do atual.");
    }
  };

  const handleConfirmEmailChange = async (password: string) => {
    if (!auth.currentUser || !password || !newEmail || !isEmailPasswordUser) {
      setEmailChangeError("Senha ou e-mail inválido.");
      return;
    }
    const normalizedEmail = normalizeEmail(newEmail);
    if (!isValidEmail(normalizedEmail)) {
      setEmailChangeError("Por favor, insira um e-mail válido.");
      return;
    }
    setEmailChangeError('');
    setEmailLoading(true);
    try {
      const credential = EmailAuthProvider.credential(auth.currentUser.email!, password);
      await reauthenticateWithCredential(auth.currentUser, credential);

      await verifyBeforeUpdateEmail(auth.currentUser, normalizedEmail);

      setShowPasswordPrompt(false);
      setNewEmail('');
      setAccountInfo("E-mail de verificação enviado para " + normalizedEmail + ". Verifique sua caixa de SPAM para acessar o link e confirmar a alteração.");

    } catch (error: any) {
      // O modal permanece ABERTO no erro: fechar obrigaria a redigitar o
      // e-mail e reabrir o modal (ex.: senha incorreta). A mensagem de erro
      // aparece dentro do modal.
      if (error.code === 'auth/invalid-credential' || error.code === 'auth/wrong-password') {
        setEmailChangeError("Senha incorreta. Por favor, tente novamente.");
      } else if (error.code === 'auth/email-already-in-use') {
        setEmailChangeError("Este e-mail já está em uso por outra conta.");
      } else if (error.code === 'auth/requires-recent-login') {
        setEmailChangeError("Sua sessão expirou por segurança. Por favor, faça o login novamente para alterar o e-mail.");
      } else {
        setEmailChangeError("Ocorreu um erro ao tentar alterar o e-mail.");
        console.error("Email update error:", error);
      }
    } finally {
      setEmailLoading(false);
    }
  };

  return (
    <>
    <div className="space-y-8 animate-fade-in">
      <h1 className="font-display text-4xl text-brand-text dark:text-rose-100">Configurações</h1>

      <div className="bg-white/80 dark:bg-gray-800/80 backdrop-blur-sm p-6 rounded-2xl shadow-lg border border-rose-100 dark:border-gray-700">
        <h2 className="font-display text-2xl text-brand-text dark:text-rose-100 mb-4">Gerenciamento da Conta</h2>
        {accountError && <p className="text-sm text-red-600 dark:text-red-400 mb-4">{accountError}</p>}
        {accountInfo && <p className="text-sm text-green-600 dark:text-green-400 mb-4">{accountInfo}</p>}
        <div className="space-y-6">
          {/* Name Change */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4 items-end">
            <div className="md:col-span-2">
              <label htmlFor="userName" className="block text-sm font-medium text-brand-light-text dark:text-gray-400">Nome Completo</label>
              <input type="text" id="userName" value={name} onChange={(e) => setName(e.target.value)} className={inputFieldClasses} />
            </div>
            <button onClick={handleSaveName} disabled={nameLoading || name === user.name} className={buttonClasses}>
              {nameLoading ? 'Salvando...' : 'Salvar Nome'}
            </button>
          </div>

          {/* Phone Change — o cadastro com Google não coleta telefone, então
              ele pode ser completado aqui depois (salvo no documento do
              usuário pelo mesmo caminho do nome). */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4 items-end">
            <div className="md:col-span-2">
              <label htmlFor="userPhone" className="block text-sm font-medium text-brand-light-text dark:text-gray-400">Telefone</label>
              <input type="tel" id="userPhone" value={phone} onChange={(e) => setPhone(formatPhone(e.target.value))} className={inputFieldClasses} placeholder="(11) 99999-8888" />
            </div>
            <button onClick={handleSavePhone} disabled={phoneLoading || phone === (user.phone ?? '')} className={buttonClasses}>
              {phoneLoading ? 'Salvando...' : 'Salvar Telefone'}
            </button>
          </div>
          
          {isEmailPasswordUser && (
            <>
              {/* Email Change */}
              <form onSubmit={handleInitiateEmailChange} className="grid grid-cols-1 md:grid-cols-3 gap-4 items-end">
                <div className="md:col-span-2">
                  <label htmlFor="userEmail" className="block text-sm font-medium text-brand-light-text dark:text-gray-400">E-mail</label>
                  <input type="email" id="userEmail" value={newEmail} onChange={(e) => setNewEmail(e.target.value)} className={inputFieldClasses} placeholder={user.email} />
                </div>
                <button type="submit" disabled={emailLoading || !newEmail || newEmail === user.email} className={buttonClasses}>
                  {emailLoading ? 'Alterando...' : 'Alterar E-mail'}
                </button>
              </form>

              {/* Password Change */}
              <div>
                <label className="block text-sm font-medium text-brand-light-text dark:text-gray-400">Senha</label>
                <button onClick={handlePasswordReset} disabled={passwordLoading} className={`${buttonClasses} mt-1 w-full md:w-auto`}>
                  {passwordLoading ? 'Enviando e-mail...' : 'Alterar Senha'}
                </button>
                <p className="text-xs text-brand-light-text dark:text-gray-500 mt-1">
                  Um link para redefinição será enviado para seu e-mail.
                </p>
              </div>
            </>
          )}

        </div>
      </div>
      
      <div className="bg-white/80 dark:bg-gray-800/80 backdrop-blur-sm p-6 rounded-2xl shadow-lg border border-rose-100 dark:border-gray-700">
        <h2 className="font-display text-2xl text-brand-text dark:text-rose-100 mb-4">Custos e Fiscais</h2>
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
            <div>
                <label htmlFor="laborCostPerHour" className="block text-sm font-medium text-brand-light-text dark:text-gray-400">Custo da Hora de Trabalho (R$/h)</label>
                <input type="text" inputMode="decimal" name="laborCostPerHour" id="laborCostPerHour" value={numericDrafts.laborCostPerHour} onChange={handleNumericInputChange} onBlur={handleNumericInputBlur} onFocus={() => setFocusedNumericField('laborCostPerHour')} className={inputFieldClasses} placeholder="15,00" />
                <p className="text-xs text-brand-light-text dark:text-gray-500 mt-1">Recalcula o custo de <strong>todas as receitas</strong> automaticamente ao alterar aqui.</p>
            </div>
             <div>
                <label htmlFor="kwhPrice" className="block text-sm font-medium text-brand-light-text dark:text-gray-400">Custo do kWh de Energia (R$)</label>
                <input type="text" inputMode="decimal" name="kwhPrice" id="kwhPrice" value={numericDrafts.kwhPrice} onChange={handleNumericInputChange} onBlur={handleNumericInputBlur} onFocus={() => setFocusedNumericField('kwhPrice')} className={inputFieldClasses} placeholder="1,20" />
                <p className="text-xs text-brand-light-text dark:text-gray-500 mt-1">Recalcula o custo de <strong>todas as receitas</strong> automaticamente ao alterar aqui.</p>
            </div>
             <div>
                <label htmlFor="gasCanisterPrice" className="block text-sm font-medium text-brand-light-text dark:text-gray-400">Preço do Botijão de Gás (13kg, R$)</label>
                <input type="text" inputMode="decimal" name="gasCanisterPrice" id="gasCanisterPrice" value={numericDrafts.gasCanisterPrice} onChange={handleNumericInputChange} onBlur={handleNumericInputBlur} onFocus={() => setFocusedNumericField('gasCanisterPrice')} className={inputFieldClasses} placeholder="120,00" />
                 <p className="text-xs text-brand-light-text dark:text-gray-500 mt-1">Baseado em ~60h de uso. Recalcula o custo de <strong>todas as receitas</strong> automaticamente ao alterar aqui.</p>
            </div>
            <div>
                <label htmlFor="taxPercentage" className="block text-sm font-medium text-brand-light-text dark:text-gray-400">Imposto (%)</label>
                <input type="text" inputMode="decimal" name="taxPercentage" id="taxPercentage" value={numericDrafts.taxPercentage} onChange={handleNumericInputChange} onBlur={handleNumericInputBlur} onFocus={() => setFocusedNumericField('taxPercentage')} className={inputFieldClasses} placeholder="8" />
                <p className="text-xs text-brand-light-text dark:text-gray-500 mt-1">Alíquota de imposto (ex: SIMPLES Nacional) que incide sobre o PREÇO DE VENDA FINAL. Este valor é <strong>copiado para cada receita no momento da criação</strong> — alterar aqui NÃO muda o imposto das receitas já criadas.</p>
            </div>
        </div>
        {numericError && <p className="text-sm text-red-600 dark:text-red-400 mt-4">{numericError}</p>}
      </div>

      <div className="bg-white/80 dark:bg-gray-800/80 backdrop-blur-sm p-6 rounded-2xl shadow-lg border border-rose-100 dark:border-gray-700">
        <h2 className="font-display text-2xl text-brand-text dark:text-rose-100 mb-4">Fórmulas Utilizadas</h2>
        <div className="space-y-4 text-sm text-brand-light-text dark:text-gray-300">
            <div className="p-4 bg-rose-50 dark:bg-gray-700/50 rounded-lg border border-rose-100 dark:border-gray-600">
                <p className="font-semibold text-brand-text dark:text-gray-100">1. Custo de Produção (CP)</p>
                <p className="mt-1">É a soma de todos os custos diretos para fazer a receita.</p>
                <code className="block bg-rose-100 dark:bg-gray-600 p-2 rounded-md my-1 text-brand-text dark:text-rose-100 text-xs md:text-sm">CP = Custo dos Ingredientes + Embalagens + Mão de Obra + Energia + Gás</code>
            </div>
            <div className="p-4 bg-rose-50 dark:bg-gray-700/50 rounded-lg border border-rose-100 dark:border-gray-600">
                <p className="font-semibold text-brand-text dark:text-gray-100">2. Preço de Venda Final (PV)</p>
                <p className="mt-1">A fórmula embute os custos percentuais (impostos, taxas) no preço final para garantir que seu lucro desejado seja líquido.</p>
                <code className="block bg-rose-100 dark:bg-gray-600 p-2 rounded-md my-1 text-brand-text dark:text-rose-100 text-xs md:text-sm">PV = (CP * (1 + %Lucro)) / (1 - %Impostos - %Custos Variáveis)</code>
                <p className="text-xs text-gray-500 dark:text-gray-400 mt-1">O lucro é calculado sobre o Custo de Produção, e o resultado é dividido pela fração restante após descontar os custos percentuais, ajustando o preço "para cima".</p>
            </div>
            <div className="p-4 bg-rose-50 dark:bg-gray-700/50 rounded-lg border border-rose-100 dark:border-gray-600">
                <p className="font-semibold text-brand-text dark:text-gray-100">Recheios e Bases</p>
                <p className="mt-1">Para recheios, o sistema calcula apenas o <strong>Custo de Produção (CP)</strong>. Impostos e lucro são aplicados somente na receita final que utiliza esse recheio, evitando dupla taxação.</p>
            </div>
        </div>
      </div>

    </div>
    <PasswordPromptModal 
        isOpen={showPasswordPrompt}
        onClose={() => { setShowPasswordPrompt(false); setEmailChangeError(''); }}
        onConfirm={handleConfirmEmailChange}
        loading={emailLoading}
        error={emailChangeError}
    />
    </>
  );
};