/**
 * WhatsApp-style message status indicators
 *
 * Usage:
 *   import { getStatusIcon, getStatusLabel } from './message-status-indicators.js';
 *
 *   // In your message component/template:
 *   const iconHtml = getStatusIcon(message.status);
 *   // → returns SVG HTML string for the checkmark indicator
 *
 *   // Or use the React/component helper:
 *   <span class="message-status status-${message.status}">${getStatusIcon(message.status)}</span>
 *
 * Firebase real-time listener example (bottom of this file)
 */

// SVG icons matching WhatsApp's design
const STATUS_ICONS = {
    // Clock icon - message queued
    pending: `<svg viewBox="0 0 16 15" width="16" height="15" fill="currentColor">
        <path d="M8 1.5a6 6 0 1 0 0 12 6 6 0 0 0 0-12ZM0 7.5a8 8 0 1 1 16 0 8 8 0 0 1-16 0Z"/>
        <path d="M8 3.5v4l3 1.5-.5 1L7 8V3.5h1Z"/>
    </svg>`,

    // Single checkmark - sent to WhatsApp servers
    sent: `<svg viewBox="0 0 16 15" width="16" height="15" fill="currentColor">
        <path d="M10.91 3.316l-.478-.372a.365.365 0 0 0-.51.063L4.566 9.879a.32.32 0 0 1-.484.033L1.891 7.769a.366.366 0 0 0-.515.006l-.423.433a.364.364 0 0 0 .006.514l3.258 3.185c.143.14.361.125.484-.033l6.272-8.048a.365.365 0 0 0-.063-.51z"/>
    </svg>`,

    // Double checkmark - delivered to device
    delivered: `<svg viewBox="0 0 16 15" width="16" height="15" fill="currentColor">
        <path d="M15.01 3.316l-.478-.372a.365.365 0 0 0-.51.063L8.666 9.879a.32.32 0 0 1-.484.033l-.358-.325a.319.319 0 0 0-.484.032l-.378.483a.418.418 0 0 0 .036.541l1.32 1.266c.143.14.361.125.484-.033l6.272-8.048a.366.366 0 0 0-.064-.512zm-4.1 0l-.478-.372a.365.365 0 0 0-.51.063L4.566 9.879a.32.32 0 0 1-.484.033L1.891 7.769a.366.366 0 0 0-.515.006l-.423.433a.364.364 0 0 0 .006.514l3.258 3.185c.143.14.361.125.484-.033l6.272-8.048a.365.365 0 0 0-.063-.51z"/>
    </svg>`,

    // Double checkmark (blue) - read by recipient
    read: `<svg viewBox="0 0 16 15" width="16" height="15" fill="currentColor">
        <path d="M15.01 3.316l-.478-.372a.365.365 0 0 0-.51.063L8.666 9.879a.32.32 0 0 1-.484.033l-.358-.325a.319.319 0 0 0-.484.032l-.378.483a.418.418 0 0 0 .036.541l1.32 1.266c.143.14.361.125.484-.033l6.272-8.048a.366.366 0 0 0-.064-.512zm-4.1 0l-.478-.372a.365.365 0 0 0-.51.063L4.566 9.879a.32.32 0 0 1-.484.033L1.891 7.769a.366.366 0 0 0-.515.006l-.423.433a.364.364 0 0 0 .006.514l3.258 3.185c.143.14.361.125.484-.033l6.272-8.048a.365.365 0 0 0-.063-.51z"/>
    </svg>`,

    // Error icon - message failed
    failed: `<svg viewBox="0 0 16 15" width="16" height="15" fill="currentColor">
        <path d="M8 1.5a6 6 0 1 0 0 12 6 6 0 0 0 0-12ZM0 7.5a8 8 0 1 1 16 0 8 8 0 0 1-16 0Z"/>
        <path d="M7 4h2v5H7V4Zm0 6h2v2H7v-2Z"/>
    </svg>`
};

// Human-readable status labels
const STATUS_LABELS = {
    pending: "Pending",
    sent: "Sent",
    delivered: "Delivered",
    read: "Read",
    failed: "Failed"
};

/**
 * Get the SVG icon HTML for a message status
 * @param {string} status - "pending" | "sent" | "delivered" | "read" | "failed"
 * @returns {string} SVG HTML string
 */
export function getStatusIcon(status) {
    return STATUS_ICONS[status] || STATUS_ICONS.pending;
}

/**
 * Get human-readable label for a status
 * @param {string} status
 * @returns {string}
 */
export function getStatusLabel(status) {
    return STATUS_LABELS[status] || "Unknown";
}

/**
 * Create a full status indicator element (icon + tooltip)
 * @param {string} status
 * @returns {string} HTML string
 */
export function createStatusIndicator(status) {
    const safeStatus = STATUS_ICONS[status] ? status : "pending";
    return `<span class="message-status status-${safeStatus}" title="${getStatusLabel(safeStatus)}">${getStatusIcon(safeStatus)}</span>`;
}

/**
 * Render message bubble with status indicator
 * @param {object} message - Firebase message document data
 * @returns {string} HTML string
 */
export function renderMessageWithStatus(message) {
    const isOutbound = message.direction === "outbound";
    const time = message.timestamp
        ? new Date(message.timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
        : "";
    const text = message.text || message.template_name || "";
    const statusHtml = isOutbound ? createStatusIndicator(message.status || "sent") : "";

    return `
        <div class="message-bubble ${isOutbound ? "outbound" : "inbound"}">
            <div class="message-text">${text}</div>
            <div class="message-meta">
                <span class="message-time">${time}</span>
                ${statusHtml}
            </div>
        </div>
    `;
}


// ─── Firebase Real-time Listener Example ───
// Use this in your front-end to get live status updates

/*
import { initializeApp } from "firebase/app";
import { getFirestore, collection, query, where, orderBy, onSnapshot } from "firebase/firestore";

const firebaseConfig = { ... };  // your config
const app = initializeApp(firebaseConfig);
const db = getFirestore(app);

// Listen to messages for a specific order (real-time updates)
function listenToMessages(orderNumber, onUpdate) {
    const q = query(
        collection(db, "whatsappMessages"),
        where("order_number", "==", orderNumber),
        orderBy("timestamp", "asc")
    );

    return onSnapshot(q, (snapshot) => {
        const messages = [];
        snapshot.forEach((doc) => {
            messages.push({ id: doc.id, ...doc.data() });
        });
        onUpdate(messages);
    });
}

// Example: render messages with live status updates
function initChat(orderNumber) {
    const container = document.getElementById("chat-messages");

    listenToMessages(orderNumber, (messages) => {
        container.innerHTML = messages
            .map(msg => renderMessageWithStatus(msg))
            .join("");
        container.scrollTop = container.scrollHeight;
    });
}
*/
