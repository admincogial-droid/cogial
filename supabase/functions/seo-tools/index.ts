import { serve } from 'https://deno.land/std@0.208.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
};

serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders });

  try {
    const authHeader = req.headers.get('Authorization');
    if (!authHeader) {
      return new Response(JSON.stringify({ success: false, error: 'Unauthorized' }), { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
      { auth: { persistSession: false } }
    );

    const { data: { user }, error: authErr } = await supabase.auth.getUser(authHeader.replace('Bearer ', ''));
    if (authErr || !user) {
      return new Response(JSON.stringify({ success: false, error: 'Unauthorized' }), { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
    }

    const { action, workspaceId, keyword, keywords, domain, competitorContent } = await req.json();

    if (!workspaceId) {
      return new Response(JSON.stringify({ success: false, error: 'Workspace ID required' }), { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
    }

    // Verify workspace membership
    const { data: member } = await supabase
      .from('workspace_members')
      .select('id')
      .eq('workspace_id', workspaceId)
      .eq('user_id', user.id)
      .maybeSingle();

    if (!member) {
      return new Response(JSON.stringify({ success: false, error: 'Forbidden: Not a workspace member' }), { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
    }

    const apiKey = Deno.env.get('OPENROUTER_API_KEY');
    if (!apiKey) {
      return new Response(JSON.stringify({ success: false, error: 'AI provider not configured' }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
    }

    // Consume 1 credit atomically before AI call
    const { data: deductRes, error: deductErr } = await supabase.rpc('consume_ai_credits', {
      p_workspace_id: workspaceId,
      p_user_id: user.id,
      p_amount: 1,
      p_operation: action || 'seo_tool',
      p_reference_id: null,
    });

    if (deductErr || !deductRes?.success) {
      return new Response(
        JSON.stringify({ success: false, error: 'Insufficient AI credits for SEO analysis.' }),
        { status: 402, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // Use lightweight model for fast structured SEO extraction, with standard fallback
    const lightModel = Deno.env.get('OPENROUTER_LIGHT_MODEL') || 'google/gemini-2.5-flash-lite';
    const standardModel = Deno.env.get('OPENROUTER_MODEL') || 'google/gemini-2.5-flash';

    const callSeoOpenRouter = async (prompt: string, preferStandard = false): Promise<Record<string, unknown>> => {
      const models = preferStandard ? [standardModel, lightModel] : [lightModel, standardModel];
      let lastErr: Error | null = null;
      for (const m of models) {
        const controller = new AbortController();
        const tid = setTimeout(() => controller.abort(), 35000);
        try {
          const aiRes = await fetch('https://openrouter.ai/api/v1/chat/completions', {
            method: 'POST',
            headers: {
              'Authorization': `Bearer ${apiKey}`,
              'Content-Type': 'application/json',
              'HTTP-Referer': Deno.env.get('OPENROUTER_SITE_URL') || 'https://pressline.ai',
              'X-Title': 'PressLine SEO',
            },
            body: JSON.stringify({
              model: m,
              messages: [{ role: 'user', content: prompt }],
              response_format: { type: 'json_object' },
              max_tokens: 1500,
              temperature: 0.4,
            }),
            signal: controller.signal,
          });
          if (aiRes.ok) {
            const data = await aiRes.json();
            const raw = data.choices?.[0]?.message?.content || '{}';
            const cleaned = raw.replace(/^```json\s*/i, '').replace(/^```\s*/i, '').replace(/\s*```$/, '').trim();
            return JSON.parse(cleaned);
          }
          lastErr = new Error(`OpenRouter status ${aiRes.status}`);
        } catch (e) {
          lastErr = e as Error;
        } finally {
          clearTimeout(tid);
        }
      }
      throw lastErr || new Error('SEO AI request failed');
    };

    try {
      if (action === 'keyword_research') {
        const prompt = `You are a search intelligence engine. Analyze the target keyword: "${keyword}".
Output ONLY valid JSON without markdown wrapping:
{
  "keyword": "${keyword}",
  "intent": "informational" | "commercial" | "transactional" | "navigational",
  "difficulty": number (1-100 AI estimate),
  "volume_range": "Low (<1K)" | "Medium (1K-10K)" | "High (10K-100K)" | "Very High (100K+)",
  "cpc_estimate": number (approximate dollars, e.g. 1.25),
  "is_ai_estimate": true,
  "long_tail_keywords": ["keyword 1", "keyword 2", "keyword 3", "keyword 4"],
  "content_angles": ["angle 1", "angle 2"],
  "suggested_title": "string"
}`;

        const parsed = await callSeoOpenRouter(prompt, false);

        const { data: savedKw } = await supabase.from('keywords').insert({
          workspace_id: workspaceId,
          user_id: user.id,
          keyword: (parsed.keyword as string) || keyword,
          intent: (parsed.intent as string) || 'informational',
          difficulty: Number(parsed.difficulty) || 30,
          volume: 0,
          cpc: Number(parsed.cpc_estimate) || 0,
        }).select().single();

        return new Response(JSON.stringify({ success: true, data: { ...(savedKw || {}), ...parsed, is_ai_estimate: true } }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      if (action === 'keyword_clustering') {
        const kwList = Array.isArray(keywords) ? keywords.join(', ') : String(keywords);
        const prompt = `You are an SEO topic cluster architect. Group the following keywords into high-impact topical clusters:
${kwList}

Output ONLY valid JSON without markdown wrapping:
{
  "clusters": [
    {
      "name": "Cluster Name",
      "primary_keyword": "main keyword",
      "keywords": ["kw1", "kw2", "kw3"],
      "intent": "informational" | "commercial" | "transactional",
      "suggested_title": "Proposed Article Title",
      "content_type": "guide" | "comparison" | "how-to" | "listicle"
    }
  ]
}`;

        const parsed = await callSeoOpenRouter(prompt, false);

        return new Response(JSON.stringify({ success: true, data: parsed }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      if (action === 'competitor_analysis') {
        const prompt = `Analyze the competitor "${domain || 'competitor'}" based ONLY on the provided content/context (do not fabricate live crawl metrics):
${String(competitorContent || '').slice(0, 4000)}

Output ONLY valid JSON:
{
  "domain": "${domain || ''}",
  "content_structure": "string",
  "core_topics": ["topic 1", "topic 2"],
  "target_keywords": ["kw1", "kw2"],
  "tone_and_style": "string",
  "content_gaps": ["gap 1", "gap 2"],
  "opportunities": ["opportunity 1", "opportunity 2"]
}`;
        const parsed = await callSeoOpenRouter(prompt, true);
        return new Response(JSON.stringify({ success: true, data: parsed }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      // Refund unused credit on unknown action
      await supabase.rpc('refund_ai_credits', {
        p_workspace_id: workspaceId,
        p_user_id: user.id,
        p_amount: 1,
        p_operation: 'unknown_seo_action_refund',
        p_reference_id: null,
      });

      return new Response(JSON.stringify({ success: false, error: 'Unknown action' }), {
        status: 400,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    } catch (aiErr) {
      await supabase.rpc('refund_ai_credits', {
        p_workspace_id: workspaceId,
        p_user_id: user.id,
        p_amount: 1,
        p_operation: 'failed_seo_refund',
        p_reference_id: null,
      });
      throw aiErr;
    }
  } catch (err: unknown) {
    return new Response(JSON.stringify({ success: false, error: (err as Error).message }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
});
