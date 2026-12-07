
export type Unit = 'g' | 'kg' | 'ml' | 'l' | 'un';
export type PackagingUnit = 'un' | 'pacote' | 'rolo' | 'm';

export interface GlobalConfig {
  paymentLink: string;
  trialDays: number;
}

export interface User {
  id: string;
  name: string;
  email: string;
  phone?: string;
  trialEndsAt?: any; // Firestore Timestamp
  hasGivenFeedback?: boolean;
  isSubscribed?: boolean;
  paymentConfirmationClicked?: boolean;
  role?: 'admin' | 'user';
}

export interface SupportMessage {
  id: string;
  senderId: string;
  senderName: string;
  senderRole: 'admin' | 'user';
  text: string;
  timestamp: any; // Firestore Timestamp
}

export type TicketStatus = 'open' | 'in_progress' | 'closed';
export type TicketCategory = 'bug' | 'improvement' | 'question' | 'other';

export interface SupportTicket {
  id: string;
  userId: string;
  userName: string;
  userEmail: string;
  subject: string;
  category: TicketCategory;
  status: TicketStatus;
  createdAt: any; // Firestore Timestamp
  updatedAt: any; // Firestore Timestamp
  messages: SupportMessage[];
}

export interface ActionHistory {
  id: string;
  timestamp: any; // Firestore Timestamp
  actionType: 'ADMIN_STATUS_CHANGE' | 'USER_CONFIRMED_PAYMENT' | 'TICKET_RESPONSE' | 'GLOBAL_CONFIG_CHANGE';
  description: string;
  adminId?: string;
  adminName?: string;
  userId: string;
  userName: string;
  details?: Record<string, any>;
}

export interface UserAuth extends User {
  password?: string;
}

export interface Purchase {
  id: string;
  date: string;
  supplier?: string;
  packagePrice: number;
  packageAmount: number;
  unit: Unit;
}

export interface Ingredient {
  id: string;
  name: string;
  supplier?: string;
  packagePrice: number;
  packageAmount: number;
  unit: Unit;
  purchaseDate?: string; // Date of the latest purchase
  history: Purchase[];
}

export interface Packaging {
  id:string;
  name: string;
  price: number;
  amount: number;
  unit: PackagingUnit;
}

export interface Equipment {
  id: string;
  name: string;
  price: number;
  quantity: number;
  supplier?: string;
  purchaseDate?: string;
  notes?: string;
}

export interface RecipeIngredient {
  id: string;
  ingredientId: string;
  amount: number;
  unit: Unit;
}

export interface IngredientSection {
  id: string;
  name: string;
  ingredients: RecipeIngredient[];
}

export interface RecipePackaging {
  id: string;
  packagingId: string;
  amount: number;
}

export interface Recipe {
  id:string;
  name: string;
  ingredientSections: IngredientSection[];
  packaging: RecipePackaging[];
  yieldAmount: number;
  yieldUnit: string;
  category?: string;
  laborMinutes: number;
  energyUsageMinutes: number;
  gasUsageMinutes: number;
  variableCostsPercentage?: number;
  profitMargin?: number;
  taxPercentage?: number;
  evaporationPercentage: number;
  preparationMethod?: string[];
  observationsTitle?: string;
  observations?: string[];
}

export interface AppSettings {
  laborCostPerHour: number;
  kwhPrice: number;
  gasCanisterPrice: number;
  taxPercentage: number;
}

export type Page = 'dashboard' | 'purchases' | 'shopping-list' | 'ingredients' | 'packaging' | 'equipment' | 'recipes' | 'settings' | 'recipe-pricer' | 'recipe-details' | 'ingredient-form' | 'packaging-form' | 'equipment-form' | 'ingredient-details' | 'fillings' | 'filling-pricer' | 'filling-details' | 'support';

export interface InvoicePurchaseItem {
  id: string;
  rawName: string;
  code?: string;
  quantity: number;
  unit: string;
  unitPrice: number;
  totalPrice: number;
  category: 'ingredient' | 'packaging' | 'equipment' | 'ignore';
  linkType: 'new' | 'existing';
  existingTargetId?: string; // ID of existing ingredient, packaging or equipment
  targetName: string;
  packageAmount: number;
  targetUnit: Unit | PackagingUnit | 'un';
  packagePrice: number;
}

export interface InvoiceReceipt {
  id: string;
  date: string;
  supplier: string;
  cnpj?: string;
  accessKey?: string;
  nfcNumber?: string;
  series?: string;
  totalAmount: number;
  paymentMethod?: string;
  items: InvoicePurchaseItem[];
  notes?: string;
  createdAt: string;
}

export interface PurchaseOrderItem {
  id: string;
  ingredientId: string;
  ingredientName: string;
  supplier?: string;
  totalRequiredAmount: number;
  recipeUnit: Unit;
  packageAmount: number;
  packageUnit: Unit;
  packagePrice: number;
  packagesToBuy: number; // Arredondado para cima: Math.ceil(...)
  estimatedCost: number;
  checked: boolean;
  notes?: string;
}

export interface PurchaseOrderRecipeRef {
  recipeId: string;
  recipeName: string;
  batches: number; // Fornadas ou multiplicador
  yieldAmount: number;
  yieldUnit: string;
}

export interface PurchaseOrder {
  id: string;
  name: string;
  createdAt: string;
  status: 'pending' | 'in_progress' | 'completed';
  recipes: PurchaseOrderRecipeRef[];
  items: PurchaseOrderItem[];
  totalEstimatedCost: number;
  notes?: string;
}

export type PriceChangeAlertItemType = 'ingredient' | 'packaging' | 'equipment';

/**
 * Alerta gerado quando uma nota fiscal importada muda o preço de um item
 * já cadastrado (ingrediente, embalagem ou equipamento). Só é criado quando
 * o preço por unidade base realmente muda — preço igual não gera alerta.
 * `dismissed` marca que a usuária já viu/dispensou o alerta no painel.
 */
export interface PriceChangeAlert {
  id: string;
  itemId: string;
  itemName: string;
  itemType: PriceChangeAlertItemType;
  oldPrice: number; // preço antes da nota — preço do pacote para ingrediente/embalagem, preço UNITÁRIO para equipamento
  newPrice: number; // preço depois da nota — preço do pacote para ingrediente/embalagem, preço UNITÁRIO para equipamento
  oldPackageAmount: number;
  newPackageAmount: number;
  oldUnit: string;
  newUnit: string;
  changePercent: number; // ex.: 9.4 (alta) ou -5.9 (queda), 1 casa decimal
  date: string; // data da compra (yyyy-mm-dd)
  supplier: string;
  receiptId: string;
  nfcNumber?: string;
  dismissed: boolean;
  createdAt: string; // ISO
}


