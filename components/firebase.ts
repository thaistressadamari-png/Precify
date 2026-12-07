import { initializeApp } from "firebase/app";
import { getAuth, GoogleAuthProvider } from "firebase/auth";
import { doc, getDoc, initializeFirestore, persistentLocalCache } from "firebase/firestore";
import { getAnalytics, isSupported, type Analytics } from "firebase/analytics";

const firebaseConfig = {
  apiKey: "AIzaSyA113Vu3Qds1Ewijwcg64ZseqjuQTpLJ50",
  authDomain: "precify-8bab5.firebaseapp.com",
  projectId: "precify-8bab5",
  storageBucket: "precify-8bab5.firebasestorage.app",
  messagingSenderId: "612404494201",
  appId: "1:612404494201:web:b0f6aa8812e4e8e9e439a8",
  measurementId: "G-T9BV2M7SZD"
};

const app = initializeApp(firebaseConfig);
export const auth = getAuth(app);
// Cache local persistente: o app continua lendo/escrevendo dados offline e
// sincroniza quando a conexão volta (parte do item H10 de persistência).
export const db = initializeFirestore(app, {
  localCache: persistentLocalCache({}),
});
export const googleProvider = new GoogleAuthProvider();

// R16 (rodada 3): mensagens específicas em pt-BR para erros do login com
// Google por popup. O fallback por redirecionamento NÃO foi implementado
// (adiado — exige teste em aparelho).
export const getGooglePopupErrorMessage = (code: string | undefined): string | null => {
  if (code === 'auth/popup-blocked') {
    return 'Seu navegador bloqueou a janela do Google. Permita popups para este site e tente de novo.';
  }
  if (code === 'auth/account-exists-with-different-credential') {
    return 'Este e-mail já tem conta com senha. Entre com e-mail e senha.';
  }
  return null;
};

// H13: getAnalytics() em top-level deixava o app em tela branca quando o
// navegador bloqueia cookies/IndexedDB (o SDK lança nesse caso). O Analytics
// é opcional: só inicializa se for suportado e nenhum erro aqui pode
// derrubar o carregamento do app.
export let analytics: Analytics | undefined;
isSupported()
  .then((supported) => {
    if (!supported) return;
    try {
      analytics = getAnalytics(app);
    } catch (error) {
      console.warn("Analytics indisponível:", error);
    }
  })
  .catch(() => {
    // Analytics indisponível — o app segue funcionando sem ele.
  });

// M18: o número de dias de trial NÃO pode ser calculado com o valor padrão
// (4 dias) antes da config global chegar do Firestore — a prop
// `globalConfig` pode ainda conter o padrão quando o usuário cria a conta.
// Esta função lê o documento no momento da criação e só usa o valor da tela
// como fallback se a leitura falhar (nesse caso, o trial pode ficar com o
// valor padrão até a config sincronizar).
export const getConfiguredTrialDays = async (fallbackDays: number): Promise<number> => {
  try {
    const snap = await getDoc(doc(db, "app_config", "global"));
    const days = snap.data()?.trialDays;
    if (typeof days === "number" && Number.isFinite(days) && days > 0) {
      return days;
    }
  } catch (error) {
    console.warn("Não foi possível ler a config global; usando trialDays da tela.", error);
  }
  return fallbackDays || 4;
};
