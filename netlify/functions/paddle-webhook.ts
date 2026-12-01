import { createClient } from '@supabase/supabase-js';
import { createHmac, timingSafeEqual } from 'node:crypto';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, paddle-signature',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

function verifyPaddleSignature(rawBody: string, signatureHeader: string | null, secret: string): boolean {
  if (!signatureHeader || !secret) return false;
  const parts = Object.fromEntries(
    signatureHeader.split(';').map((part) => {
      const [k, v] = part.split('=');
      return [k?.trim(), v?.trim()];
    })
  );
  const ts = parts.ts;
  const h1 = parts.h1;
  if (!ts || !h1) return false;

  const computed = createHmac('sha256', secret).update(`${ts}:${rawBody}`).digest('hex');
  const a = Buffer.from(computed, 'hex');
  const b = Buffer.from(h1, 'hex');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export default async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const supabaseUrl = process.env.VITE_SUPABASE_URL || '';
    const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
    const webhookSecret = process.env.PADDLE_WEBHOOK_SECRET || '';

    const rawBody = await req.text();

    if (webhookSecret) {
      const sigHeader = req.headers.get('paddle-signature') || req.headers.get('Paddle-Signature');
      if (!verifyPaddleSignature(rawBody, sigHeader, webhookSecret)) {
        return new Response(JSON.stringify({ error: 'Invalid Paddle signature' }), {
          status: 401,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }
    }

    const supabase = createClient(supabaseUrl, supabaseServiceKey, {
      auth: { persistSession: false },
    });

    const body = JSON.parse(rawBody);
    const eventType = body.event_type;
    const data = body.data;

    console.log(`[Paddle Webhook] Received event: ${eventType}`);

    if (eventType === 'transaction.completed') {
      const customData = data.custom_data || {};
      const workspaceId = customData.workspace_id;
      const planSlug = customData.plan_slug;
      const billingCycle = customData.billing_cycle || 'monthly';
      const txnId = data.id;

      if (workspaceId && planSlug) {
        // Idempotency check
        if (txnId) {
          const { data: existingBill } = await supabase
            .from('billing_history')
            .select('id')
            .eq('paddle_transaction_id', txnId)
            .maybeSingle();

          if (existingBill) {
            return new Response(JSON.stringify({ received: true, deduplicated: true }), {
              status: 200,
              headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            });
          }
        }

        const { data: plan } = await supabase.from('plans').select('*').eq('slug', planSlug).single();
        if (plan) {
          const now = new Date();
          const periodDays = billingCycle === 'yearly' ? 365 : 30;
          const periodEnd = new Date(now.getTime() + periodDays * 24 * 60 * 60 * 1000);
          const receiptNum = `REC-PL-${Date.now().toString(36).toUpperCase()}-${Math.floor(1000 + Math.random() * 9000)}`;
          const creditsAwarded = plan.credits_limit ?? 100;

          await supabase.from('workspaces').update({ plan: plan.slug, updated_at: now.toISOString() }).eq('id', workspaceId);

          await supabase.from('subscriptions').upsert({
            workspace_id: workspaceId,
            plan_id: plan.id,
            status: 'active',
            credits_limit: creditsAwarded,
            credits_used: 0,
            current_period_start: now.toISOString(),
            current_period_end: periodEnd.toISOString(),
            cancel_at_period_end: false,
            updated_at: now.toISOString(),
          }, { onConflict: 'workspace_id' });

          const { data: cb } = await supabase.from('credit_balances').select('balance').eq('workspace_id', workspaceId).maybeSingle();
          const currentBal = cb?.balance ?? 0;
          const newBal = currentBal + creditsAwarded;

          await supabase.from('credit_balances').upsert({
            workspace_id: workspaceId,
            balance: newBal,
            monthly_limit: creditsAwarded,
            updated_at: now.toISOString(),
          });

          await supabase.from('credit_transactions').insert({
            workspace_id: workspaceId,
            user_id: customData.user_id || null,
            type: 'subscription',
            amount: creditsAwarded,
            balance_after: newBal,
            operation: `paddle_webhook_${plan.slug}`,
            metadata: {
              paddle_transaction_id: txnId,
              billing_cycle: billingCycle,
              receipt_number: receiptNum,
              plan_name: plan.name,
            },
            created_at: now.toISOString(),
          });

          await supabase.from('billing_history').insert({
            workspace_id: workspaceId,
            user_id: customData.user_id || null,
            paddle_transaction_id: txnId,
            plan_name: plan.name,
            plan_slug: plan.slug,
            billing_cycle: billingCycle,
            amount: (Number(data.details?.totals?.total || 0) / 100) || (billingCycle === 'yearly' ? plan.price_yearly : plan.price_monthly),
            currency: data.currency_code || 'USD',
            status: 'paid',
            billing_period_start: now.toISOString(),
            billing_period_end: periodEnd.toISOString(),
            receipt_number: receiptNum,
            payment_method: 'Paddle Billing',
            credits_awarded: creditsAwarded,
            created_at: now.toISOString(),
          });
        }
      }
    } else if (eventType === 'subscription.canceled') {
      const workspaceId = data.custom_data?.workspace_id;
      if (workspaceId) {
        await supabase.from('subscriptions').update({
          cancel_at_period_end: true,
          status: 'canceled',
          updated_at: new Date().toISOString(),
        }).eq('workspace_id', workspaceId);
      }
    }

    return new Response(JSON.stringify({ received: true }), {
      status: 200,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  } catch (err: any) {
    return new Response(JSON.stringify({ error: err.message }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
};
