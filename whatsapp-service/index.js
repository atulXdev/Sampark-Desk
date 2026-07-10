const { Client, LocalAuth } = require('whatsapp-web.js');
const qrcode = require('qrcode');
const { createClient } = require('@supabase/supabase-js');
const dotenv = require('dotenv');
const path = require('path');

// Load env from the Next.js .env.local file
dotenv.config({ path: path.join(__dirname, '../.env.local') });

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!supabaseUrl || !supabaseKey) {
  console.error("Missing Supabase credentials in .env.local");
  process.exit(1);
}

const supabase = createClient(supabaseUrl, supabaseKey);

// Store active clients
const clients = new Map();

async function start() {
  console.log("Starting WhatsApp Unofficial Service...");

  // Subscribe to changes in whatsapp_config to start new clients
  supabase.channel('custom-all-channel')
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'whatsapp_config' },
      (payload) => {
        console.log('Change received!', payload);
        if (payload.new && payload.new.provider === 'unofficial') {
            // If status is initializing and we don't have this client, start it
            if (payload.new.status === 'initializing' && !clients.has(payload.new.user_id)) {
                initializeClient(payload.new.user_id);
            }
        }
      }
    )
    .subscribe();

  // Listen for outbound messages to send
  supabase.channel('outbound-messages')
    .on(
      'postgres_changes',
      { event: 'INSERT', schema: 'public', table: 'messages', filter: `status=eq.sending` },
      async (payload) => {
        const msg = payload.new;
        if (msg.sender_type !== 'agent' && msg.sender_type !== 'bot') return;
        
        // Find the conversation and user
        const { data: conversation } = await supabase
          .from('conversations')
          .select('user_id, contact:contacts(phone)')
          .eq('id', msg.conversation_id)
          .single();

        if (!conversation || !conversation.contact || !clients.has(conversation.user_id)) {
            console.log("Could not find connected client for outbound message");
            return;
        }
        
        const client = clients.get(conversation.user_id);
        let toPhone = conversation.contact.phone;
        if (!toPhone.includes('@')) {
            toPhone = toPhone.replace(/[^0-9]/g, '') + '@c.us';
        }

        try {
           console.log(`Sending message to ${toPhone}`);
           const sent = await client.sendMessage(toPhone, msg.content_text);
           await supabase.from('messages').update({ status: 'sent', message_id: sent.id.id }).eq('id', msg.id);
        } catch (e) {
           console.error("Error sending message", e);
           await supabase.from('messages').update({ status: 'failed' }).eq('id', msg.id);
        }
      }
    )
    .subscribe();

  // Load existing unofficial configs that need initialization or are connected
  const { data: configs, error } = await supabase
    .from('whatsapp_config')
    .select('*')
    .eq('provider', 'unofficial');

  if (error) {
    console.error("Error fetching configs:", error);
    return;
  }

  for (const config of configs) {
    if (!clients.has(config.user_id)) {
      initializeClient(config.user_id);
    }
  }
}

async function initializeClient(userId) {
  console.log(`Initializing WhatsApp Client for user: ${userId}`);
  
  const client = new Client({
    authStrategy: new LocalAuth({ clientId: userId }),
    puppeteer: {
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox']
    }
  });

  clients.set(userId, client);

  client.on('qr', async (qr) => {
    console.log(`QR RECEIVED FOR USER ${userId}`);
    // Generate base64 data URL
    try {
        const qrDataUrl = await qrcode.toDataURL(qr);
        await supabase
        .from('whatsapp_config')
        .update({ 
            qr_code: qrDataUrl, 
            status: 'qr_ready',
            updated_at: new Date()
        })
        .eq('user_id', userId);
    } catch (err) {
        console.error("Error generating QR code", err);
    }
  });

  client.on('ready', async () => {
    console.log(`Client is ready for user: ${userId}`);
    await supabase
      .from('whatsapp_config')
      .update({ 
          qr_code: null, 
          status: 'connected',
          connected_at: new Date(),
          updated_at: new Date()
      })
      .eq('user_id', userId);
  });

  client.on('authenticated', () => {
    console.log(`Client authenticated for user: ${userId}`);
  });

  client.on('auth_failure', async msg => {
    console.error(`Client auth failure for user: ${userId}`, msg);
    await supabase
      .from('whatsapp_config')
      .update({ status: 'error', updated_at: new Date() })
      .eq('user_id', userId);
  });

  client.on('disconnected', async (reason) => {
    console.log(`Client disconnected for user: ${userId}`, reason);
    await supabase
      .from('whatsapp_config')
      .update({ status: 'disconnected', updated_at: new Date() })
      .eq('user_id', userId);
    clients.delete(userId);
  });

  client.on('message', async msg => {
    console.log(`[MSG] event fired for user ${userId}  from=${msg.from}  body="${(msg.body || '').substring(0,40)}"  fromMe=${msg.fromMe}`);

    // Ignore status broadcasts
    if (msg.from === 'status@broadcast') {
      console.log('[MSG] Ignoring status@broadcast');
      return;
    }

    console.log(`[MSG] Processing message for user ${userId}:`, msg.body);
    
    try {
        const rawPhone = msg.from; // FULL JID e.g. 1234567890@c.us or ...@lid
        const displayPhone = msg.from.split('@')[0];
        const notifyName = msg._data?.notifyName || msg._data?.pushname || msg.author || displayPhone;

        let isNewContact = false;

        // 1. Find or create contact
        // We first try to find by the full rawPhone, or fallback to the old format without @
        let { data: contact } = await supabase
          .from('contacts')
          .select('*')
          .eq('user_id', userId)
          .eq('phone', rawPhone)
          .maybeSingle();

        if (!contact) {
            // Try to find old format contact
            const { data: oldContact } = await supabase
              .from('contacts')
              .select('*')
              .eq('user_id', userId)
              .eq('phone', msg.from.split('@')[0])
              .maybeSingle();
              
            if (oldContact) {
                // Update old contact to new full JID format
                const { data: updatedContact } = await supabase
                  .from('contacts')
                  .update({ phone: rawPhone, name: notifyName })
                  .eq('id', oldContact.id)
                  .select().single();
                contact = updatedContact;
            } else {
                const { data: newContact } = await supabase
                  .from('contacts')
                  .insert({ user_id: userId, phone: rawPhone, name: notifyName })
                  .select().single();
                contact = newContact;
                isNewContact = true;
            }
        } else if (!contact.name || contact.name === displayPhone) {
            await supabase.from('contacts').update({ name: notifyName }).eq('id', contact.id);
        }

        if (!contact) return; // fail safe

        // 2. Find or create conversation
        let { data: conversation } = await supabase
          .from('conversations')
          .select('*')
          .eq('user_id', userId)
          .eq('contact_id', contact.id)
          .maybeSingle();

        if (!conversation) {
          const { data: newConv } = await supabase
            .from('conversations')
            .insert({
              user_id: userId,
              contact_id: contact.id,
              status: 'open',
              unread_count: 1,
              last_message_text: msg.body || '[Media]',
              last_message_at: new Date().toISOString()
            })
            .select().single();
          conversation = newConv;
        } else {
          await supabase
            .from('conversations')
            .update({
              status: 'open',
              unread_count: (conversation.unread_count || 0) + 1,
              last_message_text: msg.body || '[Media]',
              last_message_at: new Date().toISOString(),
              updated_at: new Date().toISOString()
            })
            .eq('id', conversation.id);
        }

        const { count: priorCustomerMsgCount } = await supabase
          .from('messages')
          .select('id', { count: 'exact', head: true })
          .eq('conversation_id', conversation.id)
          .eq('sender_type', 'customer');
          
        const isFirstInboundMessage = (priorCustomerMsgCount || 0) === 0;

        // 3. Insert message
        await supabase
          .from('messages')
          .insert({
            conversation_id: conversation.id,
            sender_type: 'customer',
            content_type: msg.hasMedia ? 'image' : 'text',
            content_text: msg.body,
            message_id: msg.id.id,
            status: 'delivered'
          });

        // 4. Trigger Automations
        const automationTriggers = ['new_message_received', 'keyword_match'];
        if (isNewContact) automationTriggers.unshift('new_contact_created');
        if (isFirstInboundMessage) automationTriggers.unshift('first_inbound_message');
        
        const appUrl = process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000';
        for (const triggerType of automationTriggers) {
            try {
                await fetch(`${appUrl}/api/automations/engine`, {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        'Authorization': `Bearer ${supabaseKey}`
                    },
                    body: JSON.stringify({
                        user_id: userId,
                        trigger_type: triggerType,
                        contact_id: contact.id,
                        context: {
                            message_text: msg.body || '',
                            conversation_id: conversation.id
                        }
                    })
                });
            } catch (err) {
                console.error(`[automations] failed to trigger ${triggerType}:`, err);
            }
        }

    } catch (e) {
        console.error("Error processing incoming message", e);
        require('fs').appendFileSync('whatsapp-error.log', new Date().toISOString() + ' ' + (e.stack || e) + '\n');
    }
  });

  client.initialize();
}

start();
