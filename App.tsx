
import React, { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import type { Ingredient, Packaging, Equipment, Recipe, AppSettings, Page, Unit, User, GlobalConfig, InvoiceReceipt, PurchaseOrder, PriceChangeAlert, Purchase } from './types';
import { IngredientManager } from './components/IngredientManager';
import { PackagingManager } from './components/PackagingManager';
import { EquipmentManager } from './components/EquipmentManager';
import { PurchasesManager } from './components/PurchasesManager';
import { ShoppingListManager } from './components/ShoppingListManager';
import { Settings } from './components/Settings';
import { Dashboard } from './components/Dashboard';
import { Recipes } from './components/Recipes';
import { RecipePricer } from './components/RecipePricer';
import { RecipeDetails } from './components/RecipeDetails';
import { IngredientForm } from './components/IngredientForm';
import { PackagingForm } from './components/PackagingForm';
import { EquipmentForm } from './components/EquipmentForm';
import { IngredientDetails } from './components/IngredientDetails';
import { SupportSystem } from './components/SupportSystem';
import { defaultIngredients, defaultPackaging, defaultEquipment, defaultRecipes, defaultSettings } from './components/defaultData';
import { SunIcon } from './components/icons/SunIcon';
import { MoonIcon } from './components/icons/MoonIcon';
import { ChartBarIcon } from './components/icons/ChartBarIcon';
import { ReceiptIcon } from './components/icons/ReceiptIcon';
import { ShoppingBagIcon } from './components/icons/ShoppingBagIcon';
import { ClipboardListIcon } from './components/icons/ClipboardListIcon';
import { BoxIcon } from './components/icons/BoxIcon';
import { EquipmentIcon } from './components/icons/EquipmentIcon';
import { BookOpenIcon } from './components/icons/BookOpenIcon';
import { AdjustmentsHorizontalIcon } from './components/icons/AdjustmentsHorizontalIcon';
import { QuestionMarkCircleIcon } from './components/icons/QuestionMarkCircleIcon';
import { FireIcon } from './components/icons/FireIcon';
import { buildIngredientsWithFillings, calculateCosts } from './components/costCalculator';
// Reexportado por compatibilidade (testes e outros módulos importavam daqui).
export { buildIngredientsWithFillings } from './components/costCalculator';
import { generatePurchaseOrder } from './components/shoppingCalculator';
import { LoginPage } from './components/LoginPage';
import { LandingPage } from './components/LandingPage';
import { ArrowRightOnRectangleIcon } from './components/icons/ArrowRightOnRectangleIcon';
import { RegistrationPage } from './components/RegistrationPage';
import { auth, db } from './components/firebase';
import { onAuthStateChanged, signOut } from 'firebase/auth';
import { doc, getDoc, setDoc, addDoc, collection, updateDoc, Timestamp, onSnapshot } from 'firebase/firestore';
import { SubscriptionPage } from './components/SubscriptionPage';
import { FeedbackModal } from './components/FeedbackModal';
import { AdminDashboard } from './components/AdminDashboard';
import { trackEvent } from './components/utils';
import { AdjustmentsVerticalIcon } from './components/icons/AdjustmentsVerticalIcon';

const useDarkMode = () => {
  const [isDarkMode, setIsDarkMode] = useState<boolean>(() => {
    if (typeof window !== 'undefined') {
      return localStorage.getItem('theme') === 'dark';
    }
    return false;
  });

  useEffect(() => {
    const newTheme = isDarkMode ? 'dark' : 'light';
    localStorage.setItem('theme', newTheme);
    if (isDarkMode) {
      document.documentElement.classList.add('dark');
    } else {
      document.documentElement.classList.remove('dark');
    }
  }, [isDarkMode]);

  return [isDarkMode, setIsDarkMode] as const;
};

// ---- Pacote E1: helpers puros (exportados para testes) ----

/** Gera IDs únicos mesmo em duplicações em rajada (L4). */
export const generateUniqueId = (prefix: string): string =>
  `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

/**
 * Recalcula preço/quantidade/unidade/fornecedor/data do ingrediente a partir
 * do histórico restante (H3). Mesma lógica de `updateIngredientFromHistory`
 * do IngredientForm, sem mutar o array original.
 */
export const recalculateIngredientFromHistory = (ingredient: Ingredient, history: Purchase[]): Ingredient => {
  const sorted = [...history].sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
  if (sorted.length === 0) {
    const { purchaseDate: _purchaseDate, supplier: _supplier, ...rest } = ingredient;
    return { ...rest, history: [], packagePrice: 0, packageAmount: 0, unit: 'g' };
  }
  const latest = sorted[0];
  return {
    ...ingredient,
    supplier: latest.supplier,
    packagePrice: latest.packagePrice,
    packageAmount: latest.packageAmount,
    unit: latest.unit,
    purchaseDate: latest.date,
    history: sorted,
  };
};

/**
 * Chaves conhecidas de AppSettings. Qualquer outra chave vinda de um
 * documento antigo (ex.: `ingredientOutdatedDays`, removido pelo PR #4)
 * é descartada aqui — senão o lixo é re-salvo a cada autosave.
 */
const KNOWN_SETTING_KEYS = ['laborCostPerHour', 'kwhPrice', 'gasCanisterPrice', 'taxPercentage'] as const;

/** Merge do settings carregado com os padrões (M15): `{}` é truthy e não pode substituir os padrões. */
export const mergeSettingsWithDefaults = (loaded: Partial<AppSettings> | null | undefined): AppSettings => {
  const clean: Partial<AppSettings> = {};
  if (loaded) {
    for (const key of KNOWN_SETTING_KEYS) {
      if (loaded[key] !== undefined) clean[key] = loaded[key];
    }
  }
  return { ...defaultSettings, ...clean };
};

/**
 * Devolve os NOMES das receitas e recheios que usam o item (H4).
 * Ingredientes são referenciados por `ingredientId`; recheios, por `filling-<id>`;
 * embalagens, por `packagingId`. Equipamentos não são referenciados por receitas.
 *
 * A busca é TRANSITIVA (rodada 2): além do uso direto, inclui receitas que
 * usam recheios que usam o item — e recheios dentro de recheios, recursivamente.
 * `visited` evita loop infinito com recheio auto-referente ou cíclico (import JSON).
 */
export const findRecipesUsingItem = (itemId: string, recipes: Recipe[], fillings: Recipe[]): string[] => {
  const names = new Set<string>();
  const fillingById = new Map(fillings.map((f) => [f.id, f]));
  const usesItem = (recipe: Recipe, visited: Set<string>): boolean => {
    for (const section of recipe.ingredientSections || []) {
      for (const ri of section.ingredients || []) {
        if (ri.ingredientId === itemId || ri.ingredientId === `filling-${itemId}`) return true;
        if (typeof ri.ingredientId === 'string' && ri.ingredientId.startsWith('filling-')) {
          const fillingId = ri.ingredientId.slice('filling-'.length);
          const filling = fillingById.get(fillingId);
          if (filling && !visited.has(fillingId) && usesItem(filling, new Set([...visited, fillingId]))) return true;
        }
      }
    }
    return (recipe.packaging || []).some((p) => p.packagingId === itemId);
  };
  const scan = (list: Recipe[]) => {
    for (const recipe of list) {
      if (usesItem(recipe, new Set([recipe.id]))) names.add(recipe.name);
    }
  };
  scan(recipes);
  scan(fillings);
  return [...names];
};

/** Comparação de snapshot para o autosave (H11): só salva quando há mudança real pós-load. */
export const hasAppDataChanged = (currentSnapshot: string, lastSavedSnapshot: string | null): boolean =>
  lastSavedSnapshot === null || currentSnapshot !== lastSavedSnapshot;

/** Atraso (ms) antes da tentativa `attempt` (0-based) do retry de saveData (R15). */
export const getSaveRetryDelayMs = (attempt: number): number => 500 * (attempt + 1);

/** Normaliza o documento `appData/{uid}` lido do Firestore (load inicial e onSnapshot). */
export const parseAppDataDoc = (data: any): {
  ingredients: Ingredient[]; packaging: Packaging[]; equipment: Equipment[];
  recipes: Recipe[]; fillings: Recipe[]; settings: AppSettings;
  receipts: InvoiceReceipt[]; purchaseOrders: PurchaseOrder[]; priceChangeAlerts: PriceChangeAlert[];
} => ({
  ingredients: data.ingredients || defaultIngredients,
  packaging: data.packaging || defaultPackaging,
  equipment: data.equipment || defaultEquipment,
  recipes: data.recipes || defaultRecipes,
  fillings: data.fillings || [],
  settings: mergeSettingsWithDefaults(data.settings),
  receipts: data.receipts || [],
  purchaseOrders: data.purchaseOrders || [],
  priceChangeAlerts: data.priceChangeAlerts || [],
});

/**
 * Guarda do listener remoto (R15): decide se um snapshot do Firestore pode
 * sobrescrever o estado local. Só aplica quando (a) não há save em voo,
 * (b) não há alterações locais não salvas e (c) o remoto difere do estado
 * atual. Snapshots iguais ao último payload salvo são ecos das próprias
 * escritas e nunca são aplicados.
 */
export const shouldApplyRemoteSnapshot = (args: {
  saveInFlight: boolean;
  hasUnsavedLocalChanges: boolean;
  remoteSnapshot: string;
  currentSnapshot: string;
  lastSavedSnapshot: string | null;
}): boolean => {
  if (args.saveInFlight) return false;
  if (args.hasUnsavedLocalChanges) return false;
  if (args.lastSavedSnapshot !== null && args.remoteSnapshot === args.lastSavedSnapshot) return false;
  return args.remoteSnapshot !== args.currentSnapshot;
};

/**
 * Apara os alertas de preço ao limite, descartando os DISPENSADOS primeiro
 * (R15, BAIXO — antes, `slice(0, 100)` descartava os mais antigos, inclusive
 * não vistos). Preserva a ordem original (mais recentes primeiro).
 */
export const trimPriceChangeAlerts = (alerts: PriceChangeAlert[], max = 100): PriceChangeAlert[] => {
  if (alerts.length <= max) return alerts;
  const unseenCount = alerts.filter((a) => !a.dismissed).length;
  const unseenToKeep = Math.min(unseenCount, max);
  const dismissedToKeep = max - unseenToKeep;
  let unseenSeen = 0;
  let dismissedSeen = 0;
  return alerts.filter((a) => {
    if (!a.dismissed) {
      unseenSeen += 1;
      return unseenSeen <= unseenToKeep;
    }
    dismissedSeen += 1;
    return dismissedSeen <= dismissedToKeep;
  });
};

/** IDs de recheios e `buildIngredientsWithFillings` vivem em
 * `components/costCalculator.ts` (compartilhados com o Dashboard). */

const App: React.FC = () => {
  const [activeUser, setActiveUser] = useState<User | null>(null);
  const [authLoading, setAuthLoading] = useState(true);
  const [dataLoading, setDataLoading] = useState(false);
  const initialLoadComplete = useRef(false);
  
  const [globalConfig, setGlobalConfig] = useState<GlobalConfig>({
    paymentLink: 'https://pay.kiwify.com.br/4ISfOEL',
    trialDays: 4
  });

  const userId = activeUser?.id || null;
  
  const [page, setPage] = useState<Page>('dashboard');
  const [ingredients, setIngredients] = useState<Ingredient[]>(defaultIngredients);
  const [packaging, setPackaging] = useState<Packaging[]>(defaultPackaging);
  const [equipment, setEquipment] = useState<Equipment[]>(defaultEquipment);
  const [recipes, setRecipes] = useState<Recipe[]>(defaultRecipes);
  const [fillings, setFillings] = useState<Recipe[]>([]);
  const [settings, setSettings] = useState<AppSettings>(defaultSettings);
  const [receipts, setReceipts] = useState<InvoiceReceipt[]>([]);
  const [purchaseOrders, setPurchaseOrders] = useState<PurchaseOrder[]>([]);
  const [priceChangeAlerts, setPriceChangeAlerts] = useState<PriceChangeAlert[]>([]);
  const [activeShoppingOrderId, setActiveShoppingOrderId] = useState<string | null>(null);
  
  const [view, setView] = useState<'landing' | 'login' | 'register'>('landing');
  
  const [recipeToEdit, setRecipeToEdit] = useState<Recipe | null>(null);
  const [recipeToView, setRecipeToView] = useState<Recipe | null>(null);
  const [fillingToEdit, setFillingToEdit] = useState<Recipe | null>(null);
  const [fillingToView, setFillingToView] = useState<Recipe | null>(null);

  const [ingredientToEdit, setIngredientToEdit] = useState<Ingredient | null>(null);
  const [ingredientFormMode, setIngredientFormMode] = useState<'create' | 'edit' | 'addPurchase'>('create');
  const [ingredientToView, setIngredientToView] = useState<Ingredient | null>(null);
  const [highlightedIngredientId, setHighlightedIngredientId] = useState<string | null>(null);
  const [packagingToEdit, setPackagingToEdit] = useState<Packaging | null>(null);
  const [equipmentToEdit, setEquipmentToEdit] = useState<Equipment | null>(null);
  const [isDarkMode, setIsDarkMode] = useDarkMode();

  const [showSubscriptionFlow, setShowSubscriptionFlow] = useState(false);
  const [showFeedbackModal, setShowFeedbackModal] = useState(false);
  const [isSubmittingFeedback, setIsSubmittingFeedback] = useState(false);

  const [isCurrentUserAdmin, setIsCurrentUserAdmin] = useState(false);
  const [isAdminMode, setIsAdminMode] = useState(false);

  // Pacote E1: erros visíveis de carga/salvamento (H9/H10/H12) e controle do autosave (H11/M32)
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  // Rodada 3 (R15): estado de rede/salvamento — indicador de offline, aviso
  // de dados vindos do cache, erro de feedback e "alterações pendentes".
  const [isOffline, setIsOffline] = useState<boolean>(() => typeof navigator !== 'undefined' && !navigator.onLine);
  const [cacheNotice, setCacheNotice] = useState<string | null>(null);
  const [feedbackError, setFeedbackError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [hasUnsavedChanges, setHasUnsavedChanges] = useState(false);
  const [logoutError, setLogoutError] = useState<string | null>(null);
  const [authError, setAuthError] = useState<string | null>(null);
  const [paymentError, setPaymentError] = useState<string | null>(null);
  const [globalConfigLoaded, setGlobalConfigLoaded] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [authRetryTick, setAuthRetryTick] = useState(0);
  const lastSavedSnapshotRef = useRef<string | null>(null);
  // Rodada 3 (R15): true enquanto um setDoc está em voo — o listener
  // onSnapshot ignora snapshots nesse intervalo (podem ser ecos/estados
  // intermediários das próprias escritas).
  const saveInFlightRef = useRef(false);
  // Rodada 2: espelha o globalConfig mais recente para o efeito de auth ler
  // `trialDays` SEM re-assinar o listener quando ele muda (a re-assinatura
  // disparava `trackEvent('login')` e um `getDoc` extra a cada mudança).
  const globalConfigRef = useRef(globalConfig);
  useEffect(() => { globalConfigRef.current = globalConfig; });
  const latestDataRef = useRef<{ ingredients: Ingredient[]; packaging: Packaging[]; equipment: Equipment[]; recipes: Recipe[]; fillings: Recipe[]; settings: AppSettings; receipts: InvoiceReceipt[]; purchaseOrders: PurchaseOrder[]; priceChangeAlerts: PriceChangeAlert[] } | null>(null);
  const activeUserIdRef = useRef<string | null>(null);

  // Fetch Global Config
  useEffect(() => {
    const unsub = onSnapshot(doc(db, "app_config", "global"), (docSnap) => {
      if (docSnap.exists()) {
        setGlobalConfig(docSnap.data() as GlobalConfig);
      }
      // M18: a config chegou (mesmo que o documento não exista) — o trial pode ser calculado.
      setGlobalConfigLoaded(true);
    }, (error) => {
      // M32c: onSnapshot com callback de erro. Sem a config, usa o padrão (trial de 4 dias).
      console.error('[CONFIG] Falha ao carregar configuração global, usando padrões:', error);
      setGlobalConfigLoaded(true);
    });
    return () => unsub();
  }, []);
  
  useEffect(() => {
    // M18: não calcular o trial nem criar o documento do usuário antes do snapshot
    // da config global chegar — senão o trial pode ser criado com o padrão de 4 dias.
    if (!globalConfigLoaded) return;
    const unsubscribe = onAuthStateChanged(auth, async (user) => {
      if (user) {
        try {
            const userDocRef = doc(db, "users", user.uid);
            const userDocSnap = await getDoc(userDocRef);
            if (userDocSnap.exists()) {
              const userData = userDocSnap.data();
              if (user.email && userData.email !== user.email) {
                  await updateDoc(userDocRef, { email: user.email });
                  userData.email = user.email;
              }
              trackEvent('login', { method: user.providerData[0]?.providerId || 'email' });
              const isAdmin = userData.role === 'admin' || user.email?.toLowerCase() === 'jacques.cesar123@gmail.com';
              const fullUser: User = {
                id: user.uid,
                email: user.email!,
                name: userData.name,
                phone: userData.phone,
                trialEndsAt: userData.trialEndsAt,
                hasGivenFeedback: userData.hasGivenFeedback,
                isSubscribed: userData.isSubscribed,
                paymentConfirmationClicked: userData.paymentConfirmationClicked,
                role: userData.role
              };
              setIsCurrentUserAdmin(isAdmin);
              setActiveUser(fullUser);
              setAuthError(null);
              const trialExpired = fullUser.trialEndsAt && fullUser.trialEndsAt.toDate() < new Date();
              const isSubscribed = fullUser.isSubscribed;
              const hasGivenFeedback = fullUser.hasGivenFeedback;
              if (trialExpired && !isSubscribed && !isAdmin) {
                setShowSubscriptionFlow(true);
                if (!hasGivenFeedback) setShowFeedbackModal(true);
              } else {
                setShowSubscriptionFlow(false);
                setShowFeedbackModal(false);
              }
            } else {
               trackEvent('sign_up', { method: user.providerData[0]?.providerId || 'email' });
                // Rodada 2: trialDays lido via ref (valor mais recente), não via
                // dependência do efeito — senão o listener é recriado quando a
                // config chega/muda. A guarda `globalConfigLoaded` (A9/M18)
                // continua: sem ela, o trial poderia ser criado com o padrão.
                const trialEndDate = new Date(Date.now() + globalConfigRef.current.trialDays * 24 * 60 * 60 * 1000);
                const trialTimestamp = Timestamp.fromDate(trialEndDate);
                const newUserDoc = {
                  name: user.displayName || 'Usuário Google',
                  email: user.email,
                  trialEndsAt: trialTimestamp,
                  hasGivenFeedback: false,
                  isSubscribed: false,
                  role: 'user',
                };
                await setDoc(userDocRef, newUserDoc);
                const fullUser: User = { id: user.uid, email: user.email!, name: newUserDoc.name, trialEndsAt: trialTimestamp, hasGivenFeedback: false, isSubscribed: false, role: 'user' };
                setActiveUser(fullUser);
                setAuthError(null);
            }
        } catch (error) {
            console.error(error);
            // H12: falha de rede ao buscar o perfil NÃO desloga a usuária — mostra
            // o erro com opção de tentar de novo (a sessão do Firebase continua válida).
            setAuthError('Não foi possível carregar seus dados. Verifique sua conexão com a internet e tente novamente.');
            setActiveUser(null);
        }
      } else {
        setActiveUser(null);
        setAuthError(null);
        setPage('dashboard');
        setView('landing');
        setShowSubscriptionFlow(false);
        setShowFeedbackModal(false);
        setIsAdminMode(false);
        setIsCurrentUserAdmin(false);
      }
      setAuthLoading(false);
    });
    return () => unsubscribe();
  }, [globalConfigLoaded, authRetryTick]);

  useEffect(() => {
    activeUserIdRef.current = userId;
    if (!userId) {
        setIngredients(defaultIngredients);
        setPackaging(defaultPackaging);
        setEquipment(defaultEquipment);
        setRecipes(defaultRecipes);
        setFillings([]);
        setSettings(defaultSettings);
        setReceipts([]);
        setPurchaseOrders([]);
        setPriceChangeAlerts([]);
        initialLoadComplete.current = false;
        lastSavedSnapshotRef.current = null;
        setLoadError(null);
        setDataLoading(false);
        return;
    }
    setDataLoading(true);
    setLoadError(null);
    initialLoadComplete.current = false;
    const fetchUserId = userId;
    const fetchData = async () => {
        const userDocRef = doc(db, "appData", userId);
        try {
            const docSnap = await getDoc(userDocRef);
            // M32e: ignora o resultado se o usuário mudou no meio do carregamento.
            if (fetchUserId !== activeUserIdRef.current) return;
            if (docSnap.exists()) {
                const loaded = parseAppDataDoc(docSnap.data());
                // R15: dados vindos do cache local (offline) — avisar que o
                // que está na tela pode não ser a versão mais recente da nuvem.
                if (docSnap.metadata.fromCache) {
                  setCacheNotice('Você está offline — exibindo os dados salvos neste aparelho. Eles podem não ser a versão mais recente da nuvem.');
                } else {
                  setCacheNotice(null);
                }
                setIngredients(loaded.ingredients);
                setPackaging(loaded.packaging);
                setEquipment(loaded.equipment);
                setRecipes(loaded.recipes);
                setFillings(loaded.fillings);
                setSettings(loaded.settings);
                setReceipts(loaded.receipts);
                setPurchaseOrders(loaded.purchaseOrders);
                setPriceChangeAlerts(loaded.priceChangeAlerts);
                // H11: snapshot do estado recém-carregado — o autosave só dispara
                // quando o estado divergir dele (mudança real pós-load).
                lastSavedSnapshotRef.current = JSON.stringify(loaded);
            } else {
                lastSavedSnapshotRef.current = JSON.stringify({
                    ingredients: defaultIngredients,
                    packaging: defaultPackaging,
                    equipment: defaultEquipment,
                    recipes: defaultRecipes,
                    fillings: [],
                    settings: defaultSettings,
                    receipts: [],
                    purchaseOrders: [],
                    priceChangeAlerts: [],
                });
            }
            initialLoadComplete.current = true;
        } catch (error) {
            console.error(error);
            if (fetchUserId !== activeUserIdRef.current) return;
            // H9: erro visível — e initialLoadComplete continua false, então o
            // autosave NÃO sobrescreve a nuvem com os padrões vazios.
            // Rodada 2: a edição fica BLOQUEADA enquanto o load não funcionar
            // (ver o `inert` no <main>) — antes, a usuária editava sobre os
            // padrões e o retry bem-sucedido apagava tudo sem aviso.
            setLoadError('Não foi possível carregar seus dados da nuvem. Verifique sua conexão e toque em "Tentar novamente". Seus dados não foram apagados — o app abriu com os valores padrão apenas para visualização e a edição está bloqueada até o carregamento funcionar.');
        } finally {
            if (fetchUserId === activeUserIdRef.current) setDataLoading(false);
        }
    };
    fetchData();
  }, [userId, loadAttempt]);

  // R15: indicador de offline (listeners `online`/`offline` do navegador).
  useEffect(() => {
    const goOnline = () => { setIsOffline(false); setCacheNotice(null); };
    const goOffline = () => setIsOffline(true);
    window.addEventListener('online', goOnline);
    window.addEventListener('offline', goOffline);
    return () => {
      window.removeEventListener('online', goOnline);
      window.removeEventListener('offline', goOffline);
    };
  }, []);

  // R15: sincronização em tempo real CONSERVADORA. Após o load inicial, um
  // `onSnapshot` em `appData/{uid}` aplica o snapshot remoto SOMENTE quando
  // a guarda `shouldApplyRemoteSnapshot` permite: sem save em voo, sem
  // edição local não salva e remoto diferente do estado atual. Ecos das
  // próprias escritas são ignorados.
  // LIMITAÇÃO RESIDUAL: edições simultâneas nos dois aparelhos dentro da
  // mesma janela de segundos ainda podem se sobrescrever — a correção
  // completa exigiria escritas por campo (fora do escopo desta rodada).
  useEffect(() => {
    if (!userId) return;
    const userDocRef = doc(db, "appData", userId);
    const unsubscribe = onSnapshot(userDocRef, (docSnap) => {
      if (!initialLoadComplete.current) return;
      if (!docSnap.exists()) return;
      if (docSnap.metadata.fromCache) return;
      const remote = parseAppDataDoc(docSnap.data());
      const remoteSnapshot = JSON.stringify(remote);
      const current = latestDataRef.current;
      if (!current) return;
      const currentSnapshot = JSON.stringify(current);
      const canApply = shouldApplyRemoteSnapshot({
        saveInFlight: saveInFlightRef.current,
        hasUnsavedLocalChanges: hasAppDataChanged(currentSnapshot, lastSavedSnapshotRef.current),
        remoteSnapshot,
        currentSnapshot,
        lastSavedSnapshot: lastSavedSnapshotRef.current,
      });
      if (!canApply) return;
      setIngredients(remote.ingredients);
      setPackaging(remote.packaging);
      setEquipment(remote.equipment);
      setRecipes(remote.recipes);
      setFillings(remote.fillings);
      setSettings(remote.settings);
      setReceipts(remote.receipts);
      setPurchaseOrders(remote.purchaseOrders);
      setPriceChangeAlerts(remote.priceChangeAlerts);
      lastSavedSnapshotRef.current = remoteSnapshot;
    }, (error) => {
      console.error('[SYNC] Falha no listener de sincronização:', error);
    });
    return () => unsubscribe();
  }, [userId]);
  
  const cleanForFirestore = useCallback((obj: any): any => {
    if (obj === undefined || obj === null) return null;
    if (typeof obj === 'function') return null;
    if (Array.isArray(obj)) {
      return obj.map(item => cleanForFirestore(item)).filter(item => item !== undefined);
    }
    if (typeof obj === 'object' && !(obj instanceof Date)) {
      const cleaned: Record<string, any> = {};
      for (const [key, value] of Object.entries(obj)) {
        if (value !== undefined) {
          cleaned[key] = cleanForFirestore(value);
        }
      }
      return cleaned;
    }
    return obj;
  }, []);

  // R15: retry com backoff DENTRO do saveData — 3 tentativas com atrasos
  // crescentes (500 ms, 1000 ms), mesmo padrão de `setDocWithRetry` de
  // RegistrationPage. O banner de erro só aparece depois que as 3 falham.
  const saveData = useCallback(async (dataToSave: any): Promise<boolean> => {
    if (!userId) return false;
    const userDocRef = doc(db, "appData", userId);
    let lastError: unknown = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        saveInFlightRef.current = true;
        setIsSaving(true);
        const sanitized = cleanForFirestore(dataToSave);
        // H10: merge para não apagar campos que outro cliente/versão tenha gravado.
        await setDoc(userDocRef, sanitized, { merge: true });
        console.log('✅ [FIRESTORE] Dados sincronizados com sucesso na nuvem!');
        setSaveError(null);
        return true;
      } catch (error) {
        lastError = error;
        console.error(`❌ [FIRESTORE] Falha ao sincronizar (tentativa ${attempt + 1}/3):`, error);
        if (attempt < 2) {
          await new Promise((resolve) => setTimeout(resolve, getSaveRetryDelayMs(attempt)));
        }
      } finally {
        saveInFlightRef.current = false;
        setIsSaving(false);
      }
    }
    console.error('❌ [FIRESTORE] Falha ao sincronizar dados com o Firebase após 3 tentativas:', lastError);
    // H10: erro visível; a próxima mudança de estado tenta salvar de novo.
    setSaveError('Falha ao sincronizar seus dados com a nuvem após 3 tentativas. Suas alterações estão salvas neste aparelho e serão enviadas novamente automaticamente — ou toque em "Tentar salvar agora".');
    return false;
  }, [userId, cleanForFirestore]);

  // Mantém sempre a versão mais recente dos dados para o flush de saída (M32d).
  useEffect(() => {
    latestDataRef.current = { ingredients, packaging, equipment, recipes, fillings, settings, receipts, purchaseOrders, priceChangeAlerts };
  });

  // R15: indicador imediato de "alterações pendentes" — compara o estado
  // atual com o último snapshot salvo a cada render (o autosave confirma
  // e limpa o indicador ao salvar com sucesso).
  useEffect(() => {
    if (!initialLoadComplete.current || !latestDataRef.current) return;
    setHasUnsavedChanges(hasAppDataChanged(JSON.stringify(latestDataRef.current), lastSavedSnapshotRef.current));
  });

  // Nova tentativa manual de salvamento (banner de erro H10).
  const retrySaveNow = useCallback(async () => {
    if (!latestDataRef.current) return;
    const ok = await saveData(latestDataRef.current);
    if (ok) {
      lastSavedSnapshotRef.current = JSON.stringify(latestDataRef.current);
      setHasUnsavedChanges(false);
    }
  }, [saveData]);

  useEffect(() => {
    const handler = setTimeout(async () => {
        if (userId && initialLoadComplete.current) {
            const current = { ingredients, packaging, equipment, recipes, fillings, settings, receipts, purchaseOrders, priceChangeAlerts };
            const snapshot = JSON.stringify(current);
            // H11: sem mudança real desde o load/último save, não há nada a salvar
            // (antes, todo login reescrevia o documento inteiro 1,5 s depois).
            if (!hasAppDataChanged(snapshot, lastSavedSnapshotRef.current)) {
              setHasUnsavedChanges(false);
              return;
            }
            // R15: há mudança não salva — o indicador "alterações pendentes"
            // aparece na área do banner até o save confirmar.
            setHasUnsavedChanges(true);
            const ok = await saveData(current);
            if (ok) {
              lastSavedSnapshotRef.current = snapshot;
              setHasUnsavedChanges(false);
            }
        }
    }, 1500);
    return () => clearTimeout(handler);
  }, [ingredients, packaging, equipment, recipes, fillings, settings, receipts, purchaseOrders, priceChangeAlerts, userId, saveData]);

  // M32d: flush do autosave ao sair/fechar a aba (best-effort — o navegador pode
  // não aguardar a escrita assíncrona; o retry automático na próxima mudança cobre o resto).
  // R15: o flush também acontece em `visibilitychange` (quando a aba fica
  // oculta — ex.: trocar de app no celular), que dispara antes do
  // `beforeunload` e é mais confiável no mobile.
  useEffect(() => {
    const flush = () => {
      if (!userId || !initialLoadComplete.current || !latestDataRef.current) return;
      if (hasAppDataChanged(JSON.stringify(latestDataRef.current), lastSavedSnapshotRef.current)) {
        void saveData(latestDataRef.current);
      }
    };
    const handleVisibilityChange = () => {
      if (document.hidden) flush();
    };
    window.addEventListener('beforeunload', flush);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      window.removeEventListener('beforeunload', flush);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [userId, saveData]);
  
  // R4 (rodada 3): sintéticos de recheio calculados bottom-up com proteção
  // anti-ciclo — ver `buildIngredientsWithFillings`.
  const ingredientsWithFillings = useMemo(() => {
    // (L32) Sem filtro por rendimento líquido: recheio com rendimento 0 não é
    // "excluído" — o custo dele é 0 com aviso (guarda em costCalculator).
    return buildIngredientsWithFillings(ingredients, fillings, packaging, settings);
  }, [ingredients, fillings, packaging, settings]);

  const handleSaveRecipe = (recipe: Recipe) => {
    setRecipes(prev => {
      const exists = prev.some(r => r.id === recipe.id);
      if (exists) return prev.map(r => r.id === recipe.id ? recipe : r);
      return [...prev, recipe];
    });
    setPage('recipes');
    setRecipeToEdit(null);
  };
  const handleEditRecipe = (recipe: Recipe) => { setRecipeToEdit(recipe); setPage('recipe-pricer'); };
  const handleDeleteRecipe = (recipeId: string) => { setRecipes(prev => prev.filter(r => r.id !== recipeId)); setPage('recipes'); setRecipeToView(null); };
  const handleViewRecipeDetails = (recipe: Recipe) => { setRecipeToView(recipe); setPage('recipe-details'); }
  const handleAddNewRecipe = () => { setRecipeToEdit(null); setPage('recipe-pricer'); };

  const handleSaveFilling = (filling: Recipe) => {
    setFillings(prev => {
      const exists = prev.some(r => r.id === filling.id);
      if (exists) return prev.map(r => r.id === filling.id ? filling : r);
      return [...prev, filling];
    });
    setPage('fillings');
    setFillingToEdit(null);
  };
  const handleEditFilling = (filling: Recipe) => { setFillingToEdit(filling); setPage('filling-pricer'); };
  const handleDeleteFilling = (fillingId: string) => { setFillings(prev => prev.filter(r => r.id !== fillingId)); setPage('fillings'); setFillingToView(null); };
  const handleViewFillingDetails = (filling: Recipe) => { setFillingToView(filling); setPage('filling-details'); };
  const handleAddNewFilling = () => { setFillingToEdit(null); setPage('filling-pricer'); };

  const handleAddNewIngredient = () => { setIngredientToEdit(null); setIngredientFormMode('create'); setPage('ingredient-form'); };
  const handleEditIngredient = (ingredient: Ingredient) => { setIngredientToEdit(ingredient); setIngredientFormMode('edit'); setPage('ingredient-form'); };
  const handleStartAddPurchase = (ingredient: Ingredient) => { setIngredientToEdit(ingredient); setIngredientFormMode('addPurchase'); setPage('ingredient-form'); };
  const handleViewIngredientDetails = (ingredient: Ingredient) => { setIngredientToView(ingredient); setPage('ingredient-details'); };
  
  const handleDeleteIngredient = (ingredientId: string) => {
    setIngredients(prev => prev.filter(i => i.id !== ingredientId));
    if (ingredientToView?.id === ingredientId) {
      setIngredientToView(null);
      setPage('ingredients');
    }
  };

  // H4: nomes das receitas/recheios que usam o item — os gerenciadores (pacote E2)
  // consomem esta prop nos modais de confirmação de exclusão.
  const findRecipesUsing = useCallback((itemId: string): string[] => {
    return findRecipesUsingItem(itemId, recipes, fillings);
  }, [recipes, fillings]);

  // H3: excluir uma compra recalcula o preço vigente a partir da compra restante
  // mais recente (antes, só filtrava o histórico e o preço antigo permanecia).
  const handleDeletePurchase = (ingredientId: string, purchaseId: string) => {
    setIngredients(prev => prev.map(i => {
      if (i.id !== ingredientId) return i;
      return recalculateIngredientFromHistory(i, i.history.filter(h => h.id !== purchaseId));
    }));
    // Mantém a tela de detalhes sincronizada (ingredientToView é uma cópia do item).
    if (ingredientToView?.id === ingredientId) {
      setIngredientToView(recalculateIngredientFromHistory(ingredientToView, ingredientToView.history.filter(h => h.id !== purchaseId)));
    }
  };
  // H3 (verificado): embalagens e equipamentos não têm histórico de compras
  // (types.ts: Packaging/Equipment não têm `history`), então não há handler
  // análogo de exclusão de compra para eles.

  const handleSaveIngredient = (ingredient: Ingredient) => {
    const wasEditing = !!ingredientToEdit;
    setIngredients(prev => {
      const exists = prev.some(i => i.id === ingredient.id);
      if (exists) return prev.map(i => (i.id === ingredient.id ? ingredient : i));
      return [...prev, ingredient];
    });
    setIngredientToEdit(null);
    if (wasEditing) {
      if (ingredientFormMode === 'addPurchase') {
        setIngredientToView(ingredient); setPage('ingredient-details');
      } else {
        setHighlightedIngredientId(ingredient.id); setPage('ingredients');
      }
    } else setPage('ingredients');
  };

  const handleAddNewPackaging = () => { setPackagingToEdit(null); setPage('packaging-form'); };
  const handleEditPackaging = (pkg: Packaging) => { setPackagingToEdit(pkg); setPage('packaging-form'); };
  const handleSavePackaging = (pkg: Packaging) => {
    setPackaging(prev => {
      const exists = prev.some(p => p.id === pkg.id);
      if (exists) return prev.map(p => (p.id === pkg.id ? pkg : p));
      return [...prev, pkg];
    });
    setPage('packaging'); setPackagingToEdit(null);
  };
  // R11 (rodada 3): excluir uma embalagem usada também remove as linhas
  // `RecipePackaging` que apontam para ela em receitas E recheios — antes
  // a linha ficava órfã ("fantasma") e seu custo era desconsiderado em silêncio.
  const handleDeletePackaging = (packagingId: string) => {
    setPackaging(prev => prev.filter(p => p.id !== packagingId));
    const stripLines = (list: Recipe[]): Recipe[] =>
      list.map((r) => ({ ...r, packaging: (r.packaging || []).filter((p) => p.packagingId !== packagingId) }));
    setRecipes(prev => stripLines(prev));
    setFillings(prev => stripLines(prev));
  };

  const handleAddNewEquipment = () => { setEquipmentToEdit(null); setPage('equipment-form'); };
  const handleEditEquipment = (item: Equipment) => { setEquipmentToEdit(item); setPage('equipment-form'); };
  const handleSaveEquipment = (item: Equipment) => {
    setEquipment(prev => {
      const exists = prev.some(e => e.id === item.id);
      if (exists) return prev.map(e => (e.id === item.id ? item : e));
      return [...prev, item];
    });
    setPage('equipment'); setEquipmentToEdit(null);
  };
  const handleDeleteEquipment = (equipmentId: string) => { setEquipment(prev => prev.filter(e => e.id !== equipmentId)); };

  const handleDismissPriceAlert = (alertId: string) => {
    setPriceChangeAlerts(prev => prev.map(a => a.id === alertId ? { ...a, dismissed: true } : a));
  };

  const handleDismissAllPriceAlerts = () => {
    setPriceChangeAlerts(prev => prev.map(a => ({ ...a, dismissed: true })));
  };

  // H2 (rodada 2): a detecção de duplicatas acontece em
  // PurchasesManager.handleConfirmReview, ANTES de onSaveReceipt e
  // onBatchUpdateCatalog — aqui só salvamos (editar um cupom já salvo, com o
  // mesmo id, atualiza em vez de duplicar).
  const handleSaveReceipt = (receipt: InvoiceReceipt) => {
    setReceipts(prev => {
      const exists = prev.some(r => r.id === receipt.id);
      if (exists) return prev.map(r => r.id === receipt.id ? receipt : r);
      return [receipt, ...prev];
    });
  };

  const handleDeleteReceipt = (receiptId: string) => {
    setReceipts(prev => prev.filter(r => r.id !== receiptId));
  };

  const handleBatchUpdateCatalog = (
    newIngredients: Ingredient[],
    updatedIngredients: Ingredient[],
    newPackaging: Packaging[],
    updatedPackaging: Packaging[],
    newEquipment?: Equipment[],
    updatedEquipment?: Equipment[],
    newPriceChangeAlerts?: PriceChangeAlert[]
  ) => {
    if (newPriceChangeAlerts && newPriceChangeAlerts.length > 0) {
      // Alertas de preço mudado pela nota: os mais recentes primeiro, no máximo 100 guardados.
      // R15: ao aparar, os DISPENSADOS saem primeiro — alertas não vistos não somem no limite.
      setPriceChangeAlerts(prev => trimPriceChangeAlerts([...newPriceChangeAlerts, ...prev], 100));
    }
    if (newIngredients.length > 0 || updatedIngredients.length > 0) {
      setIngredients(prev => {
        let next = [...prev];
        updatedIngredients.forEach(updated => {
          next = next.map(i => i.id === updated.id ? updated : i);
        });
        newIngredients.forEach(newItem => {
          if (!next.some(i => i.id === newItem.id)) {
            next.push(newItem);
          }
        });
        return next;
      });
    }

    if (newPackaging.length > 0 || updatedPackaging.length > 0) {
      setPackaging(prev => {
        let next = [...prev];
        updatedPackaging.forEach(updated => {
          next = next.map(p => p.id === updated.id ? updated : p);
        });
        newPackaging.forEach(newItem => {
          if (!next.some(p => p.id === newItem.id)) {
            next.push(newItem);
          }
        });
        return next;
      });
    }

    if ((newEquipment && newEquipment.length > 0) || (updatedEquipment && updatedEquipment.length > 0)) {
      setEquipment(prev => {
        let next = [...prev];
        (updatedEquipment || []).forEach(updated => {
          next = next.map(e => e.id === updated.id ? updated : e);
        });
        (newEquipment || []).forEach(newItem => {
          if (!next.some(e => e.id === newItem.id)) {
            next.push(newItem);
          }
        });
        return next;
      });
    }
  };

  const handleLogout = () => signOut(auth).catch((err) => {
    console.error('Falha ao sair:', err);
    setLogoutError('Não foi possível sair. Verifique a conexão e tente novamente.');
  });
  
  const handleUserUpdate = async (updatedData: any) => {
    if (!activeUser) return;
    try {
        const userDocRef = doc(db, "users", activeUser.id);
        await updateDoc(userDocRef, updatedData);
        setActiveUser(prevUser => prevUser ? { ...prevUser, ...updatedData } : null);
    } catch (error) { throw error; }
  };

  const handleFeedbackSubmit = async (feedback: string) => {
    if (!activeUser) return;
    setIsSubmittingFeedback(true);
    setFeedbackError(null);
    try {
        await addDoc(collection(db, 'feedback'), { userId: activeUser.id, userName: activeUser.name, feedback, submittedAt: new Date() });
        await updateDoc(doc(db, "users", activeUser.id), { hasGivenFeedback: true });
        setActiveUser(prev => prev ? {...prev, hasGivenFeedback: true} : null);
        setShowFeedbackModal(false);
    } catch (error) {
      // R15: falha ao enviar feedback NÃO é mais silenciosa — o erro aparece
      // embutido acima do modal (que permanece aberto) e o envio pode ser tentado de novo.
      // O FeedbackModal não aceita prop de erro (fora dos arquivos do pacote H),
      // então o erro é exibido pelo App, sobre o modal.
      console.error(error);
      setFeedbackError('Não foi possível enviar seu feedback. Verifique sua conexão e tente novamente.');
    } finally { setIsSubmittingFeedback(false); }
  };
  
  const handleUserPaymentConfirmation = async () => {
    if (!activeUser || activeUser.paymentConfirmationClicked) return;
    const currentTrialEnd = activeUser.trialEndsAt ? activeUser.trialEndsAt.toDate() : new Date();
    const newTrialEnd = new Date(currentTrialEnd.getTime() + 1 * 24 * 60 * 60 * 1000);
    const newTrialTimestamp = Timestamp.fromDate(newTrialEnd);
    try {
        // M32b: aguardar o updateDoc ANTES de atualizar o estado local — se a
        // escrita falhar, o app não mostra um trial estendido que não existe.
        await updateDoc(doc(db, "users", activeUser.id), { paymentConfirmationClicked: true, trialEndsAt: newTrialTimestamp });
        await addDoc(collection(db, 'action_history'), { timestamp: Timestamp.now(), actionType: 'USER_CONFIRMED_PAYMENT', description: `Usuário '${activeUser.name}' confirmou o pagamento.`, userId: activeUser.id, userName: activeUser.name });
        setActiveUser(prev => prev ? {...prev, paymentConfirmationClicked: true, trialEndsAt: newTrialTimestamp} : null);
        setShowSubscriptionFlow(false);
        setPaymentError(null);
    } catch (error) {
        console.error(error);
        setPaymentError('Não foi possível confirmar o pagamento. Verifique sua conexão e tente novamente — nenhum dia extra foi aplicado.');
    }
  };

  const handleSavePurchaseOrder = (order: PurchaseOrder) => {
    setPurchaseOrders(prev => {
      const exists = prev.some(o => o.id === order.id);
      if (exists) return prev.map(o => o.id === order.id ? order : o);
      return [order, ...prev];
    });
  };

  const handleDeletePurchaseOrder = (orderId: string) => {
    setPurchaseOrders(prev => prev.filter(o => o.id !== orderId));
    if (activeShoppingOrderId === orderId) {
      setActiveShoppingOrderId(null);
    }
  };

  const handleGeneratePurchaseOrderFromRecipes = (selections: { recipe: Recipe; batches: number }[]) => {
    const newOrder = generatePurchaseOrder(selections, ingredients, fillings, undefined, packaging);
    handleSavePurchaseOrder(newOrder);
    setActiveShoppingOrderId(newOrder.id);
    setPage('shopping-list');
  };

  const renderPage = () => {
    switch (page) {
      case 'dashboard':
        return <Dashboard ingredients={ingredients} recipes={recipes} fillings={fillings} packaging={packaging} settings={settings} setPage={setPage} onGoToEditRecipe={handleEditRecipe} priceChangeAlerts={priceChangeAlerts} onDismissPriceAlert={handleDismissPriceAlert} onDismissAllPriceAlerts={handleDismissAllPriceAlerts} />;
      case 'purchases':
        return (
          <PurchasesManager
            receipts={receipts}
            ingredients={ingredients}
            packaging={packaging}
            equipment={equipment}
            onSaveReceipt={handleSaveReceipt}
            onDeleteReceipt={handleDeleteReceipt}
            onBatchUpdateCatalog={handleBatchUpdateCatalog}
          />
        );
      case 'shopping-list':
        return (
          <ShoppingListManager
            purchaseOrders={purchaseOrders}
            recipes={recipes}
            ingredients={ingredients}
            fillings={fillings}
            packagingItems={packaging}
            onSaveOrder={handleSavePurchaseOrder}
            onDeleteOrder={handleDeletePurchaseOrder}
            onNavigateToRecipes={() => setPage('recipes')}
            selectedOrderId={activeShoppingOrderId}
            onSelectOrder={setActiveShoppingOrderId}
          />
        );
      case 'ingredients':
        return <IngredientManager ingredients={ingredients} onAddNew={handleAddNewIngredient} onEdit={handleEditIngredient} onDelete={handleDeleteIngredient} onViewDetails={handleViewIngredientDetails} onImport={setIngredients} highlightedId={highlightedIngredientId} onHighlightComplete={() => setHighlightedIngredientId(null)} findRecipesUsing={findRecipesUsing} onDuplicate={(i) => handleSaveIngredient({...i, id: generateUniqueId('ing'), name: i.name + ' (Cópia)', history: i.history.map(p => ({...p, id: generateUniqueId('purch')}))})} />;
      case 'packaging':
        return <PackagingManager packaging={packaging} onAddNew={handleAddNewPackaging} onEdit={handleEditPackaging} onDelete={handleDeletePackaging} onImport={setPackaging} findRecipesUsing={findRecipesUsing} onDuplicate={(p) => handleSavePackaging({...p, id: generateUniqueId('pkg'), name: p.name + ' (Cópia)'})} />;
      case 'equipment':
        return <EquipmentManager equipment={equipment} onAddNew={handleAddNewEquipment} onEdit={handleEditEquipment} onDelete={handleDeleteEquipment} onImport={setEquipment} findRecipesUsing={findRecipesUsing} onDuplicate={(e) => handleSaveEquipment({...e, id: generateUniqueId('equip'), name: e.name + ' (Cópia)'})} />;
      case 'recipes':
        return (
          <Recipes
            recipes={recipes}
            type="recipe"
            onAddNew={handleAddNewRecipe}
            onEdit={handleEditRecipe}
            onDelete={handleDeleteRecipe}
            onViewDetails={handleViewRecipeDetails}
            ingredients={ingredientsWithFillings}
            packagingItems={packaging}
            settings={settings}
            onImport={setRecipes}
            fillings={fillings}
            findRecipesUsing={findRecipesUsing}
            // R13 (rodada 3): deep copy de `ingredientSections` e `packaging` —
            // o spread raso fazia a cópia compartilhar as seções com a original.
            onDuplicate={(r) => handleSaveRecipe({ ...r, id: generateUniqueId('recipe'), name: r.name + ' (Cópia)', ingredientSections: JSON.parse(JSON.stringify(r.ingredientSections ?? [])), packaging: JSON.parse(JSON.stringify(r.packaging ?? [])) })}
            onGeneratePurchaseOrder={handleGeneratePurchaseOrderFromRecipes}
          />
        );
      case 'fillings':
        // R4: a lista de recheios também usa `ingredientsWithFillings` — um
        // recheio que usa outro recheio precisa do sintético para o custo.
        return <Recipes recipes={fillings} type="filling" onAddNew={handleAddNewFilling} onEdit={handleEditFilling} onDelete={handleDeleteFilling} onViewDetails={handleViewFillingDetails} ingredients={ingredientsWithFillings} packagingItems={packaging} settings={settings} onImport={setFillings} findRecipesUsing={findRecipesUsing} onDuplicate={(f) => handleSaveFilling({ ...f, id: generateUniqueId('filling'), name: f.name + ' (Cópia)', ingredientSections: JSON.parse(JSON.stringify(f.ingredientSections ?? [])), packaging: JSON.parse(JSON.stringify(f.packaging ?? [])) })} />;
      case 'settings':
        return <Settings settings={settings} onUpdateSettings={setSettings} user={activeUser!} onUserUpdate={handleUserUpdate} />;
      case 'support':
        return <SupportSystem user={activeUser!} />;
      case 'recipe-pricer':
        return <RecipePricer ingredients={ingredientsWithFillings} packagingItems={packaging} settings={settings} type="recipe" onSave={handleSaveRecipe} onCancel={() => setPage('recipes')} recipeToEdit={recipeToEdit} />;
      case 'recipe-details':
        return recipeToView ? <RecipeDetails recipe={recipeToView} type="recipe" ingredients={ingredientsWithFillings} packagingItems={packaging} settings={settings} onEdit={handleEditRecipe} onDelete={handleDeleteRecipe} onClose={() => setPage('recipes')} onGeneratePurchaseOrder={(r) => handleGeneratePurchaseOrderFromRecipes([{ recipe: r, batches: 1 }])} findRecipesUsing={findRecipesUsing} /> : null;
      case 'filling-pricer':
        return <RecipePricer ingredients={ingredientsWithFillings} packagingItems={packaging} settings={settings} type="filling" onSave={handleSaveFilling} onCancel={() => setPage('fillings')} recipeToEdit={fillingToEdit} />;
      case 'filling-details':
        return fillingToView ? <RecipeDetails recipe={fillingToView} type="filling" ingredients={ingredientsWithFillings} packagingItems={packaging} settings={settings} onEdit={handleEditFilling} onDelete={handleDeleteFilling} onClose={() => setPage('fillings')} findRecipesUsing={findRecipesUsing} /> : null;
      case 'ingredient-form':
        return <IngredientForm onSave={handleSaveIngredient} onCancel={() => setPage('ingredients')} ingredientToEdit={ingredientToEdit} mode={ingredientFormMode} existingNames={ingredients.map(i => i.name)} />;
      case 'packaging-form':
        return <PackagingForm onSave={handleSavePackaging} onCancel={() => setPage('packaging')} packagingToEdit={packagingToEdit} existingNames={packaging.map(p => p.name)} />;
      case 'equipment-form':
        return <EquipmentForm onSave={handleSaveEquipment} onCancel={() => setPage('equipment')} equipmentToEdit={equipmentToEdit} />;
      case 'ingredient-details':
        return ingredientToView ? <IngredientDetails ingredient={ingredientToView} onEdit={handleStartAddPurchase} onDelete={handleDeleteIngredient} onDeletePurchase={handleDeletePurchase} onClose={() => setPage('ingredients')} findRecipesUsing={findRecipesUsing} /> : null;
      default: return <div>Página não encontrada</div>;
    }
  };

  const getBasePage = (currentPage: Page): Page => {
    if (['recipe-pricer', 'recipe-details'].includes(currentPage)) return 'recipes';
    if (['filling-pricer', 'filling-details'].includes(currentPage)) return 'fillings';
    if (['ingredient-form', 'ingredient-details'].includes(currentPage)) return 'ingredients';
    if (currentPage === 'packaging-form') return 'packaging';
    if (currentPage === 'equipment-form') return 'equipment';
    return currentPage;
  };
  const activePage = getBasePage(page);
  
  const NavItem: React.FC<{ label: string; targetPage: Page; icon: React.ElementType }> = ({ label, targetPage, icon: Icon }) => (
    <button
      onClick={() => setPage(targetPage)}
      className={`flex items-center gap-2 px-3.5 py-2.5 rounded-xl text-sm font-semibold transition-all whitespace-nowrap lg:w-full lg:px-4 lg:py-3 ${
        activePage === targetPage
          ? 'bg-brand-primary text-white shadow-md shadow-rose-500/20'
          : 'text-brand-light-text dark:text-gray-300 hover:bg-rose-100/70 dark:hover:bg-gray-700/70'
      }`}
    >
      <Icon className="w-5 h-5 flex-shrink-0" />
      <span className="text-sm font-medium">{label}</span>
    </button>
  );

  if (authLoading) return <div className="bg-rose-50 dark:bg-gray-900 min-h-screen flex items-center justify-center"><h1 className="font-display text-4xl font-bold text-brand-primary animate-pulse">Precify</h1></div>;

  if (!activeUser) {
    // H12: erro de rede no login mostra esta tela com retry — sem deslogar.
    if (authError) {
      return (
        <div className="bg-rose-50 dark:bg-gray-900 min-h-screen flex flex-col items-center justify-center px-4 text-center">
          <h1 className="font-display text-4xl font-bold text-brand-primary">Precify</h1>
          <p className="mt-4 text-brand-light-text dark:text-gray-300 max-w-md">{authError}</p>
          <button
            onClick={() => { setAuthError(null); setAuthLoading(true); setAuthRetryTick((t) => t + 1); }}
            className="min-h-11 mt-6 px-5 py-2.5 rounded-xl bg-brand-primary text-white text-sm font-semibold shadow-md hover:opacity-90 transition"
          >
            Tentar novamente
          </button>
          <button onClick={() => { setAuthError(null); setView('landing'); }} className="mt-3 text-sm text-brand-light-text dark:text-gray-400 underline">Voltar para o início</button>
        </div>
      );
    }
    if (view === 'landing') return <LandingPage onNavigateToRegister={() => setView('register')} onNavigateToLogin={() => setView('login')} />;
    if (view === 'register') return <RegistrationPage onRegisterSuccess={setActiveUser} onNavigateToLogin={() => setView('login')} globalConfig={globalConfig} />;
    return <LoginPage onNavigateToLanding={() => setView('landing')} onNavigateToRegister={() => setView('register')} globalConfig={globalConfig} />;
  }

  if (isAdminMode) return <AdminDashboard onLogout={handleLogout} currentUser={activeUser} onGoToApp={() => setIsAdminMode(false)} globalConfig={globalConfig} />;

  if (showSubscriptionFlow) return <>{paymentError && (
    <div role="alert" className="fixed top-3 left-1/2 -translate-x-1/2 z-50 max-w-md w-[calc(100%-2rem)] p-3 rounded-2xl bg-red-50 border border-red-200 text-red-800 text-sm flex items-center gap-3 shadow-lg">
      <span className="flex-1">{paymentError}</span>
      <button onClick={() => setPaymentError(null)} className="font-bold px-1" aria-label="Fechar aviso">×</button>
    </div>
  )}<SubscriptionPage user={activeUser} onPaymentConfirmationClick={handleUserPaymentConfirmation} onLogout={handleLogout} globalConfig={globalConfig} />{showFeedbackModal && <FeedbackModal onSubmit={handleFeedbackSubmit} loading={isSubmittingFeedback} />}{feedbackError && showFeedbackModal && (
    <div role="alert" className="fixed top-3 left-1/2 -translate-x-1/2 z-[60] max-w-md w-[calc(100%-2rem)] p-3 rounded-2xl bg-red-50 border border-red-200 text-red-800 text-sm flex items-center gap-3 shadow-lg">
      <span className="flex-1">{feedbackError}</span>
      <button onClick={() => setFeedbackError(null)} className="font-bold px-1 min-h-11 min-w-11" aria-label="Fechar aviso">×</button>
    </div>
  )}</>;

  if (dataLoading) return <div className="bg-rose-50 dark:bg-gray-900 min-h-screen flex flex-col items-center justify-center"><h1 className="font-display text-4xl font-bold text-brand-primary animate-pulse">Precify</h1><p className="mt-4 text-brand-light-text">Carregando seus dados...</p></div>;

  return (
    <div className="bg-rose-50 dark:bg-gray-900 min-h-screen text-brand-text dark:text-gray-200 font-sans transition-colors pb-12">
      <div className="container mx-auto px-3 sm:px-6 py-4 sm:py-8">
        {isOffline && (
          <div role="alert" className="mb-4 p-4 rounded-2xl bg-amber-50 dark:bg-amber-900/30 border border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-200 text-sm flex flex-wrap items-center gap-3">
            <span className="flex-1 min-w-[200px]">Você está offline — as alterações serão enviadas quando a conexão voltar.</span>
          </div>
        )}
        {cacheNotice && !isOffline && (
          <div role="note" className="mb-4 p-4 rounded-2xl bg-sky-50 dark:bg-sky-900/30 border border-sky-200 dark:border-sky-800 text-sky-800 dark:text-sky-200 text-sm flex flex-wrap items-center gap-3">
            <span className="flex-1 min-w-[200px]">{cacheNotice}</span>
          </div>
        )}
        {(hasUnsavedChanges || isSaving) && !saveError && (
          <div role="status" className="mb-4 p-3 rounded-2xl bg-rose-50 dark:bg-gray-800/80 border border-rose-100 dark:border-gray-700 text-brand-light-text dark:text-gray-300 text-sm">
            {isSaving ? 'Salvando…' : 'Alterações pendentes — serão salvas automaticamente.'}
          </div>
        )}
        {loadError && (
          <div role="alert" className="mb-4 p-4 rounded-2xl bg-red-50 dark:bg-red-900/30 border border-red-200 dark:border-red-800 text-red-800 dark:text-red-200 text-sm flex flex-wrap items-center gap-3">
            <span className="flex-1 min-w-[200px]">{loadError}</span>
            <button onClick={() => setLoadAttempt((a) => a + 1)} className="min-h-11 px-3 py-1.5 rounded-xl bg-red-600 text-white text-xs font-semibold hover:bg-red-700 transition">Tentar novamente</button>
          </div>
        )}
        {saveError && (
          <div role="alert" className="mb-4 p-4 rounded-2xl bg-amber-50 dark:bg-amber-900/30 border border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-200 text-sm flex flex-wrap items-center gap-3">
            <span className="flex-1 min-w-[200px]">{saveError}</span>
            <button onClick={() => void retrySaveNow()} className="min-h-11 px-3 py-1.5 rounded-xl bg-amber-600 text-white text-xs font-semibold hover:bg-amber-700 transition">Tentar salvar agora</button>
          </div>
        )}
        {logoutError && (
          <div role="alert" className="mb-4 p-4 rounded-2xl bg-amber-50 dark:bg-amber-900/30 border border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-200 text-sm flex flex-wrap items-center gap-3">
            <span className="flex-1 min-w-[200px]">{logoutError}</span>
            <button onClick={() => setLogoutError(null)} className="min-h-11 px-3 py-1.5 rounded-xl bg-amber-600 text-white text-xs font-semibold hover:bg-amber-700 transition">Fechar</button>
          </div>
        )}
        <header className="flex justify-between items-center mb-6 flex-wrap gap-3">
          <div className="flex items-center gap-3">
            <h1 className="font-display text-2xl sm:text-3xl font-bold text-brand-primary">Precify</h1>
            <span className="hidden sm:inline-block px-2.5 py-0.5 rounded-full text-xs font-semibold bg-rose-100 dark:bg-rose-900/40 text-brand-primary dark:text-rose-200">
              Precificador Confeitaria
            </span>
          </div>
          <div className="flex items-center gap-2 sm:gap-4">
            <span className="text-sm text-brand-light-text dark:text-gray-300">
              Olá, <span className="font-semibold text-brand-text dark:text-rose-100">{activeUser.name.split(' ')[0]}</span>
            </span>
            {isCurrentUserAdmin && (
              <button
                onClick={() => setIsAdminMode(true)}
                disabled={!!loadError}
                title={loadError ? 'Indisponível até seus dados carregarem' : undefined}
                className="flex items-center gap-1.5 p-2 rounded-xl text-xs font-semibold text-brand-light-text hover:bg-rose-100 dark:hover:bg-gray-700 transition disabled:opacity-40"
              >
                <AdjustmentsVerticalIcon className="w-5 h-5" />
                <span className="hidden md:inline">Admin</span>
              </button>
            )}
            <button
              onClick={() => setIsDarkMode(!isDarkMode)}
              className="p-2 rounded-xl text-brand-light-text hover:bg-rose-100 dark:hover:bg-gray-700 transition"
              title="Alternar tema claro/escuro"
            >
              {isDarkMode ? <SunIcon className="w-5 h-5" /> : <MoonIcon className="w-5 h-5" />}
            </button>
          </div>
        </header>

        <div className="lg:grid lg:grid-cols-12 lg:gap-8 min-w-0 max-w-full">
          {/* Navigation - Horizontal scroll on mobile, vertical sidebar on desktop */}
          <aside className="lg:col-span-2 mb-6 lg:mb-0 min-w-0">
            <nav className="relative flex lg:flex-col overflow-x-auto no-scrollbar gap-1.5 sm:gap-2 bg-white/80 dark:bg-gray-800/80 backdrop-blur-sm p-2 rounded-2xl shadow-lg border border-rose-100 dark:border-gray-700">
              {/* R19: fade na borda direita indica que há mais itens rolando (só no mobile, onde o menu rola). */}
              <span aria-hidden="true" className="pointer-events-none absolute right-0 top-0 h-full w-10 rounded-r-2xl bg-gradient-to-l from-white dark:from-gray-800 to-transparent lg:hidden" />
              <NavItem label="Dashboard" targetPage="dashboard" icon={ChartBarIcon} />
              <NavItem label="Compras & Notas" targetPage="purchases" icon={ReceiptIcon} />
              <NavItem label="Lista de Compras" targetPage="shopping-list" icon={ClipboardListIcon} />
              <NavItem label="Ingredientes" targetPage="ingredients" icon={ShoppingBagIcon} />
              <NavItem label="Embalagens" targetPage="packaging" icon={BoxIcon} />
              <NavItem label="Equipamentos" targetPage="equipment" icon={EquipmentIcon} />
              <NavItem label="Receitas" targetPage="recipes" icon={BookOpenIcon} />
              <NavItem label="Recheios" targetPage="fillings" icon={FireIcon} />
              <NavItem label="Ajustes" targetPage="settings" icon={AdjustmentsHorizontalIcon} />
              <NavItem label="Suporte" targetPage="support" icon={QuestionMarkCircleIcon} />
              <div className="border-t border-rose-100 dark:border-gray-700 my-1 hidden lg:block" />
              <button
                onClick={handleLogout}
                className="flex items-center gap-2 px-3.5 py-2.5 rounded-xl text-sm font-semibold text-brand-light-text dark:text-gray-400 hover:bg-rose-100/70 dark:hover:bg-gray-700/70 transition whitespace-nowrap lg:w-full lg:px-4 lg:py-3"
              >
                <ArrowRightOnRectangleIcon className="w-5 h-5 flex-shrink-0" />
                <span className="text-sm font-medium">Sair</span>
              </button>
            </nav>
          </aside>
          {/* Rodada 2: com loadError, o conteúdo fica somente-leitura (`inert`
              bloqueia clique E teclado; `pointer-events-none` cobre o mouse e
              o `opacity` sinaliza o estado). O banner de erro com o botão
              "Tentar novamente" fica FORA daqui, então o retry continua
              clicável. A navegação e o "Sair" (no <aside>) seguem liberados. */}
          <main inert={!!loadError} aria-disabled={!!loadError} className={`lg:col-span-10 min-w-0 max-w-full overflow-x-hidden ${loadError ? 'pointer-events-none select-none opacity-60' : ''}`}>
            {loadError && (
              <div role="note" className="mb-4 p-3 rounded-2xl bg-red-50 dark:bg-red-900/30 border border-red-200 dark:border-red-800 text-red-800 dark:text-red-200 text-sm font-semibold">
                Somente visualização — a edição está bloqueada até seus dados carregarem. Toque em "Tentar novamente" acima.
              </div>
            )}
            {renderPage()}
          </main>
        </div>
      </div>
    </div>
  );
};

export default App;
