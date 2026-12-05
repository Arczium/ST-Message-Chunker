import { extension_settings, renderExtensionTemplate } from "../../../extensions.js";
import { getTokenCount } from "../../../tokenizers.js";
import { saveSettingsDebounced, eventSource, event_types, chat_metadata } from "../../../../script.js";

const extensionName = "ST-Message-Chunker";

const defaultSettings = {
    mode: 'messages',
    chunkSize: 10,
    minMessages: 30,
    maxTokens: 6000
};

let settings = {};

function updateUI() {
    console.log(`[ST Message Chunker] Updating interface. Current mode: ${$('#mchunker_mode').val()}`);
    $('#mchunker_messages_container').hide();
    $('#mchunker_tokens_container').hide();
    $('#mchunker_chunk_container').hide();

    const mode = $('#mchunker_mode').val();

    if (mode !== 'off') {
        $('#mchunker_chunk_container').show();
    }

    if (mode === 'messages') {
        $('#mchunker_messages_container').show();

        const minMsg = Number($('#mchunker_min_messages').val());
        const chunk = Number($('#mchunker_chunk_size').val());
        $('#mchunker_max_messages_display').text(minMsg + chunk);
    } else if (mode === 'tokens') {
        $('#mchunker_tokens_container').show();
    }
}

async function initExtension() {
    console.log(`[ST Message Chunker] Starting extension initialization...`);
    if (!extension_settings[extensionName]) {
        extension_settings[extensionName] = {};
    }

    settings = Object.assign({}, defaultSettings, extension_settings[extensionName]);

    const settingsHtml = await renderExtensionTemplate('third-party/ST-Message-Chunker', 'settings');

    $('#extensions_settings2').append(settingsHtml);

    $('#mchunker_mode').val(settings.mode);
    $('#mchunker_chunk_size').val(settings.chunkSize);
    $('#mchunker_min_messages').val(settings.minMessages);
    $('#mchunker_max_tokens').val(settings.maxTokens);

    updateUI();

    eventSource.on(event_types.GENERATE_BEFORE_COMBINE_PROMPTS, function (chatCopy) {
        console.log(`[ST Message Chunker] Intercepted GENERATE_BEFORE_COMBINE_PROMPTS!`);

        if (chatCopy && chatCopy.length !== undefined) {
            trimContext(chatCopy);
        } else {
            console.log(`[ST Message Chunker] Error: Valid chat array not found! Data looks like:`, chatCopy);
        }
    });

    $('#mchunker_mode').on('change', function () {
        settings.mode = $(this).val();
        extension_settings[extensionName] = settings;
        saveSettingsDebounced();
        updateUI();
    });

    $('#mchunker_chunk_size, #mchunker_min_messages, #mchunker_max_tokens').on('input', function () {
        settings.chunkSize = Number($('#mchunker_chunk_size').val());
        settings.minMessages = Number($('#mchunker_min_messages').val());
        settings.maxTokens = Number($('#mchunker_max_tokens').val());

        extension_settings[extensionName] = settings;
        saveSettingsDebounced();
        updateUI();
    });

    console.log(`[ST Message Chunker] Initialization finished successfully.`);
}

function isToolCallMessage(msg) {
    return Array.isArray(msg?.extra?.tool_invocations) && msg.extra.tool_invocations.length > 0;
}

function isHistoryMessage(msg) {
    return !msg.is_system && Boolean(msg.send_date);
}

function dropChunk(chatCopy, historyMsgs, chunkSize) {
    const messagesToDrop = historyMsgs.slice(0, chunkSize);
    const firstKept = historyMsgs[chunkSize];

    for (const msg of messagesToDrop) {
        const index = chatCopy.indexOf(msg);
        if (index !== -1) {
            chatCopy.splice(index, 1);
        }
    }

    if (firstKept) {
        const cutoffIndex = chatCopy.indexOf(firstKept);
        let droppedTools = 0;

        for (let i = cutoffIndex - 1; i >= 0; i--) {
            if (isToolCallMessage(chatCopy[i])) {
                chatCopy.splice(i, 1);
                droppedTools++;
            }
        }

        if (droppedTools > 0) {
            console.log(`[ST Message Chunker] Dropped ${droppedTools} tool-call message(s) prior to new chunk anchor.`);
        }

        return firstKept.send_date || null;
    }

    return null;
}

function trimContext(chatCopy) {
    console.log(`[ST Message Chunker] Received chat array with ${chatCopy.length} messages.`);
    if (settings.mode === 'off' || typeof chat_metadata === 'undefined') return;

    let anchorDate = chat_metadata['mchunker_anchor_date'] || 0;

    // Determine the positional cutoff for orphaned tool-call records.
    // Covers both messages hidden prior to the first visible turn (e.g., Memory Books)
    // and messages dropped behind an existing chunk anchor.
    const firstVisibleIndex = chatCopy.findIndex(m => !m.is_system);
    let toolCutoffIndex = firstVisibleIndex > 0 ? firstVisibleIndex : 0;

    if (anchorDate) {
        const anchorIndex = chatCopy.findIndex(m => isHistoryMessage(m) && m.send_date >= anchorDate);
        if (anchorIndex === -1) {
            toolCutoffIndex = chatCopy.length;
        } else {
            toolCutoffIndex = Math.max(toolCutoffIndex, anchorIndex);
        }
    }

    let prunedTools = 0;

    // The critical cleanup loop
    for (let i = chatCopy.length - 1; i >= 0; i--) {
        const msg = chatCopy[i];

        if (anchorDate && isHistoryMessage(msg) && msg.send_date < anchorDate) {
            chatCopy.splice(i, 1);
        } else if (isToolCallMessage(msg) && i < toolCutoffIndex) {
            chatCopy.splice(i, 1);
            prunedTools++;
        }
    }

    if (prunedTools > 0) {
        console.log(`[ST Message Chunker] Pruned ${prunedTools} orphaned tool-call message(s) before cutoff.`);
    }

    // Routing to the correct mode
    if (settings.mode === 'messages') {
        anchorDate = modusMaxMessages(chatCopy, anchorDate);
    } else if (settings.mode === 'tokens') {
        anchorDate = modusMaxTokens(chatCopy, anchorDate);
    }

    chat_metadata['mchunker_anchor_date'] = anchorDate;
}

function modusMaxMessages(chatCopy, anchorDate) {
    const maxAllowed = settings.minMessages + settings.chunkSize;
    let historyMsgs = chatCopy.filter(isHistoryMessage);

    while (historyMsgs.length > maxAllowed) {
        console.log(`[ST Message Chunker] [Message Mode] Chat length (${historyMsgs.length}) > Max (${maxAllowed}). Splicing ${settings.chunkSize} messages...`);

        const nextAnchor = dropChunk(chatCopy, historyMsgs, settings.chunkSize);
        if (nextAnchor) {
            anchorDate = nextAnchor;
        }

        historyMsgs = chatCopy.filter(isHistoryMessage);
    }

    console.log(`[ST Message Chunker] [Message Mode] Finished loop. New Anchor: ${anchorDate} | Final Sent Messages: ${chatCopy.length}`);

    return anchorDate;
}

function getChatTokens(chatArray) {
    const parts = [];
    for (const message of chatArray) {
        if (!message.is_system && message.mes) {
            parts.push(message.mes);
        }
        if (isToolCallMessage(message)) {
            parts.push(JSON.stringify(message.extra.tool_invocations));
        }
    }
    return getTokenCount(parts.join('\n'));
}

function modusMaxTokens(chatCopy, anchorDate) {
    let currentTokens = getChatTokens(chatCopy);
    console.log(`[ST Message Chunker] [Token Mode] Initial tokens evaluated at: ${currentTokens}. Target max: ${settings.maxTokens}`);

    while (currentTokens > settings.maxTokens) {
        const historyMsgs = chatCopy.filter(isHistoryMessage);

        if (historyMsgs.length <= settings.chunkSize) {
            console.log(`[ST Message Chunker] [Token Mode] Chat length too small to chunk further. Breaking loop.`);
            break;
        }

        console.log(`[ST Message Chunker] [Token Mode] Tokens (${currentTokens}) > Max (${settings.maxTokens}). Splicing ${settings.chunkSize} messages...`);

        const nextAnchor = dropChunk(chatCopy, historyMsgs, settings.chunkSize);
        if (nextAnchor) {
            anchorDate = nextAnchor;
        }

        currentTokens = getChatTokens(chatCopy);
    }

    console.log(`[ST Message Chunker] [Token Mode] Finished loop. New Anchor: ${anchorDate} | Sent Messages: ${chatCopy.length} | Final Tokens: ${currentTokens}`);

    return anchorDate;
}

window['MessageChunker_trimContext'] = trimContext;

jQuery(async () => {
    await initExtension();
});
