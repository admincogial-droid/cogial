import { supabase } from '@/lib/supabase';
import type { Plan } from '@/types';

export interface BillingHistoryItem {
  id: string;
  receiptNumber: string;
  planName: string;
  planSlug: string;
  billingCycle: 'monthly' | 'yearly';
  amount: number;
  currency: string;
  status: 'paid' | 'pending' | 'refunded';
  billingPeriodStart: string;
  billingPeriodEnd: string;
  createdAt: string;
  paymentMethod: string;
  paddleTransactionId?: string;
  creditsAwarded: number;
}

export interface PaddleCheckoutResult {
  success: boolean;
  url?: string;
  isVerificationPending?: boolean;
  openedOverlay?: boolean;
  activated?: boolean;
  message?: string;
  receiptNumber?: string;
  newBalance?: number;
}

const PADDLE_CLIENT_TOKEN =
  import.meta.env.VITE_PADDLE_CLIENT_TOKEN || 'live_1df524905f8ad034fbde80a8078';
const PADDLE_ENV: 'sandbox' | 'live' =
  import.meta.env.VITE_PADDLE_ENV === 'sandbox' ? 'sandbox' : 'live';

declare global {
  interface Window {
    Paddle?: {
      Environment?: {
        set: (env: 'sandbox' | 'live' | 'production') => void;
      };
      Initialize: (options: {
        token: string;
        eventCallback?: (event: any) => void;
        checkout?: any;
      }) => void;
      Checkout?: {
        open: (options: {
          items?: Array<{ priceId: string; quantity: number }>;
          transactionId?: string;
          customer?: { email?: string };
          customData?: Record<string, any>;
          settings?: Record<string, any>;
        }) => void;
      };
    };
  }
}

let isPaddleInitialized = false;

/**
 * Initializes Paddle.js v2 SDK with live token
 */
export function initPaddleJs(onPaymentSuccess?: (data: any) => void): boolean {
  if (typeof window === 'undefined') return false;

  if (window.Paddle) {
    try {
      if (!isPaddleInitialized) {
        if (window.Paddle.Environment?.set) {
          window.Paddle.Environment.set(PADDLE_ENV);
        }
        window.Paddle.Initialize({
          token: PADDLE_CLIENT_TOKEN,
          eventCallback: (event: any) => {
            if (event?.name === 'checkout.completed' && onPaymentSuccess) {
              onPaymentSuccess(event.data);
            }
          },
        });
        isPaddleInitialized = true;
      }
      return true;
    } catch (e) {
      console.warn('Paddle.js init warning:', e);
      return false;
    }
  }
  return false;
}

/**
 * Initiates real Paddle checkout in production
 * Opens Paddle.js overlay or server checkout URL
 */
export async function startPaddleCheckout(params: {
  plan: Plan;
  billingCycle: 'monthly' | 'yearly';
  workspaceId: string;
  userId: string;
  userEmail?: string;
  onPaymentSuccess?: () => void;
}): Promise<PaddleCheckoutResult> {
  const { plan, billingCycle, workspaceId, userId, userEmail, onPaymentSuccess } = params;
  const targetPriceId = billingCycle === 'yearly' ? plan.stripe_price_yearly : plan.stripe_price_monthly;

  if (!targetPriceId) {
    throw new Error(`Price ID not configured for ${plan.name} (${billingCycle})`);
  }

  // 1. First attempt: Launch native Paddle.js checkout overlay
  if (typeof window !== 'undefined' && window.Paddle) {
    try {
      initPaddleJs(async (paymentData) => {
        console.log('[Paddle] Payment completed successfully!', paymentData);
        await executeDirectPlanUpgrade({
          plan,
          billingCycle,
          workspaceId,
          userId,
          paddleTransactionId: paymentData?.transaction_id || paymentData?.id,
        });
        if (onPaymentSuccess) onPaymentSuccess();
      });

      if (window.Paddle.Checkout?.open) {
        window.Paddle.Checkout.open({
          items: [{ priceId: targetPriceId, quantity: 1 }],
          customer: userEmail ? { email: userEmail } : undefined,
          customData: {
            workspace_id: workspaceId,
            user_id: userId,
            plan_slug: plan.slug,
            billing_cycle: billingCycle,
          },
          settings: {
            displayMode: 'overlay',
            theme: document.documentElement.classList.contains('dark') ? 'dark' : 'light',
            successUrl: `${window.location.origin}/dashboard/billing?checkout=success`,
          },
        });

        return {
          success: true,
          openedOverlay: true,
          message: 'Paddle checkout launched.',
        };
      }
    } catch (paddleJsErr) {
      console.warn('Paddle.js Checkout.open error, attempting API route:', paddleJsErr);
    }
  }

  // 2. Second attempt: Call serverless Netlify checkout endpoint or Supabase Edge Function
  try {
    const session = (await supabase.auth.getSession()).data.session;
    const token = session?.access_token;

    const netlifyRes = await fetch('/.netlify/functions/paddle-checkout', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { 'Authorization': `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({
        priceId: targetPriceId,
        workspaceId,
        userEmail,
        planSlug: plan.slug,
        billingCycle,
      }),
    }).catch(() => null);

    if (netlifyRes && netlifyRes.ok) {
      const netlifyData = await netlifyRes.json();
      if (netlifyData.success && netlifyData.url) {
        window.location.href = netlifyData.url;
        return { success: true, url: netlifyData.url };
      }
      if (netlifyData.isVerificationPending) {
        return {
          success: false,
          isVerificationPending: true,
          message: netlifyData.error?.message || 'Checkouts are awaiting onboarding approval in your Paddle Dashboard.',
        };
      }
    }

    // Try Supabase Edge Function
    const { data: edgeData, error: edgeErr } = await supabase.functions.invoke('paddle-checkout', {
      body: {
        planId: plan.id,
        priceId: targetPriceId,
        workspaceId,
        billingCycle,
        userEmail,
        simulate: false,
      },
    });

    if (!edgeErr && edgeData?.success && edgeData?.url) {
      window.location.href = edgeData.url;
      return { success: true, url: edgeData.url };
    }

    if (edgeData?.isVerificationPending) {
      return {
        success: false,
        isVerificationPending: true,
        message: edgeData?.error?.message || 'Checkouts are awaiting onboarding approval in your Paddle Dashboard.',
      };
    }

    throw new Error('Unable to initialize checkout. Please ensure your Paddle live account onboarding is complete.');
  } catch (err: unknown) {
    const msg = (err as Error).message || 'Failed to start Paddle checkout';
    return {
      success: false,
      isVerificationPending: msg.includes('onboarding') || msg.includes('not_enabled'),
      message: msg,
    };
  }
}

/**
 * Server-verified execution of plan upgrade after Paddle checkout completion.
 * Never mutates credits or subscriptions directly from the browser.
 */
export async function executeDirectPlanUpgrade(params: {
  plan: Plan;
  billingCycle: 'monthly' | 'yearly';
  workspaceId: string;
  userId: string;
  paddleTransactionId?: string;
}): Promise<PaddleCheckoutResult> {
  const { plan, billingCycle, workspaceId, paddleTransactionId } = params;

  if (!paddleTransactionId) {
    return {
      success: false,
      message: 'A verified Paddle transaction ID is required to activate a subscription.',
    };
  }

  const session = (await supabase.auth.getSession()).data.session;
  const token = session?.access_token;

  // 1. Try Netlify serverless verification endpoint
  try {
    const res = await fetch('/.netlify/functions/activate-subscription', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { 'Authorization': `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({
        workspaceId,
        planSlug: plan.slug,
        billingCycle,
        paddleTransactionId,
      }),
    });

    if (res.ok) {
      const data = await res.json();
      if (data.success) {
        return {
          success: true,
          activated: true,
          newBalance: data.newBalance,
          receiptNumber: data.receiptNumber,
        };
      }
    }
  } catch (netErr) {
    console.warn('Netlify activate-subscription unavailable, trying Supabase Edge Function:', netErr);
  }

  // 2. Fallback to Supabase Edge Function transaction verification
  const { data: edgeData, error: edgeErr } = await supabase.functions.invoke('paddle-checkout', {
    body: {
      action: 'verify_transaction',
      planId: plan.id,
      planSlug: plan.slug,
      workspaceId,
      billingCycle,
      paddleTransactionId,
    },
  });

  if (edgeErr || !edgeData?.success) {
    return {
      success: false,
      message: edgeData?.error?.message || edgeErr?.message || 'Payment verification pending. Credits will be applied once Paddle webhook confirms.',
    };
  }

  return {
    success: true,
    activated: true,
    newBalance: edgeData.newBalance,
    receiptNumber: edgeData.receiptNumber,
  };
}

/**
 * Retrieves billing history & tax invoices for the workspace
 */
export async function getBillingHistory(workspaceId: string): Promise<BillingHistoryItem[]> {
  const client = supabase as any;

  try {
    const { data: settingsRow } = await client
      .from('settings')
      .select('value')
      .eq('workspace_id', workspaceId)
      .eq('key', 'billing_history')
      .maybeSingle();

    if (settingsRow && Array.isArray(settingsRow.value) && settingsRow.value.length > 0) {
      return settingsRow.value as BillingHistoryItem[];
    }
  } catch (e) {
    console.warn('Could not query settings table for billing_history:', e);
  }

  try {
    const { data: txns } = await client
      .from('credit_transactions')
      .select('*')
      .eq('workspace_id', workspaceId)
      .eq('type', 'subscription')
      .order('created_at', { ascending: false })
      .limit(20);

    if (txns && txns.length > 0) {
      return txns.map((t: any) => ({
        id: t.id,
        receiptNumber: t.metadata?.receipt_number || `REC-${t.id.slice(0, 8).toUpperCase()}`,
        planName: t.metadata?.plan_name || 'Active Subscription',
        planSlug: 'plan',
        billingCycle: t.metadata?.billing_cycle || 'monthly',
        amount: Number(t.metadata?.amount) || 49,
        currency: 'USD',
        status: 'paid',
        billingPeriodStart: t.created_at,
        billingPeriodEnd: new Date(new Date(t.created_at).getTime() + 30 * 24 * 60 * 60 * 1000).toISOString(),
        createdAt: t.created_at,
        paymentMethod: 'Paddle Billing (Live)',
        paddleTransactionId: t.metadata?.paddle_transaction_id || t.reference_id,
        creditsAwarded: Math.abs(t.amount),
      }));
    }
  } catch (e) {
    console.warn('Could not query credit_transactions for billing history:', e);
  }

  return [];
}

export const fetchBillingHistory = getBillingHistory;
