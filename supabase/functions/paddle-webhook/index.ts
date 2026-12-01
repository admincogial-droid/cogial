import { serve } from 'https://deno.land/std@0.208.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, paddle-signature',
};

async function verifyPaddleSignature(rawBody: string, signatureHeader: string | null, secret: string): Promise<boolean> {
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

  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const signedPayload = `${ts}:${rawBody}`;
  const signatureBuffer = await crypto.subtle.sign('HMAC', key, encoder.encode(signedPayload));
  const computedHex = Array.from(new Uint8Array(signatureBuffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');

  if (computedHex.length !== h1.length) return false;
  let diff = 0;
  for (let i = 0; i < computedHex.length; i++) {
    diff |= computedHex.charCodeAt(i) ^ h1.charCodeAt(i);
  }
  return diff === 0;
}

serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders });
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? '';
  const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
  const webhookSecret = Deno.env.get('PADDLE_WEBHOOK_SECRET') ?? '';

  const supabase = createClient(supabaseUrl, supabaseServiceKey, {
    auth: { persistSession: false },
  });

  try {
    const rawBody = await req.text();

    if (webhookSecret) {
      const sigHeader = req.headers.get('paddle-signature') || req.headers.get('Paddle-Signature');
      const isValid = await verifyPaddleSignature(rawBody, sigHeader, webhookSecret);
      if (!isValid) {
        return new Response(JSON.stringify({ error: 'Invalid Paddle webhook signature' }), {
          status: 401,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }
    }

    const body = JSON.parse(rawBody);
    const eventType = body.event_type;
    const data = body.data;

    console.log(`[paddle-webhook] Received event: ${eventType}`);

    if (eventType === 'transaction.completed') {
      const customData = data.custom_data || {};
      const workspaceId = customData.workspace_id;
      const planSlug = customData.plan_slug;
      const billingCycle = customData.billing_cycle || 'monthly';
      const txnId = data.id;

      if (workspaceId && planSlug) {
        // Idempotency check: skip if transaction already processed
        if (txnId) {
          const { data: existingBill } = await supabase
            .from('billing_history')
            .select('id')
            .eq('paddle_transaction_id', txnId)
            .maybeSingle();

          if (existingBill) {
            return new Response(JSON.stringify({ received: true, deduplicated: true }), {
              headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            });
          }
        }

        // Fetch plan
        const { data: plan } = await supabase.from('plans').select('*').eq('slug', planSlug).single();
        if (plan) {
          const now = new Date();
          const periodDays = billingCycle === 'yearly' ? 365 : 30;
          const periodEnd = new Date(now.getTime() + periodDays * 24 * 60 * 60 * 1000);
          const receiptNum = `REC-${Date.now().toString(36).toUpperCase()}-${Math.floor(1000 + Math.random() * 9000)}`;
          const creditsAwarded = plan.credits_limit ?? 100;

          // 1. Update workspace
          await supabase.from('workspaces').update({ plan: plan.slug, updated_at: now.toISOString() }).eq('id', workspaceId);

          // 2. Update subscription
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

          // 3. Update credit balance
          const { data: cb } = await supabase.from('credit_balances').select('balance').eq('workspace_id', workspaceId).maybeSingle();
          const currentBal = cb?.balance ?? 0;
          const newBal = currentBal + creditsAwarded;

          await supabase.from('credit_balances').upsert({
            workspace_id: workspaceId,
            balance: newBal,
            monthly_limit: creditsAwarded,
            updated_at: now.toISOString(),
          });

          // 4. Log transaction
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
          });

          // 5. Insert billing history
          const receiptRecord = {
            id: crypto.randomUUID(),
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
          };

          await supabase.from('billing_history').insert(receiptRecord);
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
    } else if (eventType === 'subscription.past_due') {
      const workspaceId = data.custom_data?.workspace_id;
      if (workspaceId) {
        await supabase.from('subscriptions').update({
          status: 'past_due',
          updated_at: new Date().toISOString(),
        }).eq('workspace_id', workspaceId);
      }
    }

    return new Response(JSON.stringify({ received: true }), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  } catch (err: unknown) {
    console.error('[paddle-webhook error]:', (err as Error).message);
    return new Response(JSON.stringify({ error: (err as Error).message }), {
      status: 400,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
});
