const express = require('express');
const cors    = require('cors');
const fs      = require('fs');
const https   = require('https');
const app     = express();

app.use(cors());
app.use(express.json());

// ═══════════════════════════════════════════
//  ТВОИ ДАННЫЕ — ЗАПОЛНИ
// ═══════════════════════════════════════════
const MERCHANT_ID = '69ef17a76b5f5b87976f3264';
const PAYME_KEY   = 'g92T?IUQGAPSV7JcJ@?p@0uadQxhCN%on3gk'; // Кабинет Payme → Приложение → Ключи
const PORT        = 3001;
const ORDERS_FILE = './orders.json';

// ═══════════════════════════════════════════
//  ХРАНИЛИЩЕ ЗАКАЗОВ (файл orders.json)
// ═══════════════════════════════════════════
function loadOrders() {
  try {
    if (fs.existsSync(ORDERS_FILE))
      return JSON.parse(fs.readFileSync(ORDERS_FILE, 'utf8'));
  } catch(e) {}
  return {};
}
function saveOrders() {
  fs.writeFileSync(ORDERS_FILE, JSON.stringify(orders, null, 2));
}
let orders = loadOrders();

// ═══════════════════════════════════════════
//  ЗАПРОС К PAYME — CheckTransaction
//  Спрашиваем у Payme: оплачен ли заказ?
// ═══════════════════════════════════════════
function askPayme(transactionId) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({
      method: 'CheckTransaction',
      params: { id: transactionId }
    });
    const auth = Buffer.from(`Paycom:${PAYME_KEY}`).toString('base64');
    const options = {
      hostname: 'checkout.paycom.uz',
      path: '/api',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Basic ${auth}`,
        'Content-Length': Buffer.byteLength(body)
      }
    };
    const req = https.request(options, res => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => { try { resolve(JSON.parse(data)); } catch(e) { reject(e); } });
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

// ═══════════════════════════════════════════
//  POLLING — каждые 3 секунды спрашиваем
//  у Payme статус транзакции
// ═══════════════════════════════════════════
const activePollings = {};

function startPolling(orderId) {
  if (activePollings[orderId]) return;
  console.log(`[Polling] 🔄 Старт для заказа ${orderId}`);

  const interval = setInterval(async () => {
    const order = orders[orderId];
    if (!order) return stopPolling(orderId);

    // Уже финальный статус — стоп
    if (order.status === 'paid' || order.status === 'cancelled') {
      return stopPolling(orderId);
    }

    // Нет transactionId — Payme ещё не создал транзакцию, ждём
    if (!order.transactionId) {
      console.log(`[Polling] Заказ ${orderId} — ждём создания транзакции...`);
      return;
    }

    try {
      const result = await askPayme(order.transactionId);
      const state  = result?.result?.state;
      console.log(`[Polling] Заказ ${orderId} → state=${state}`);

      if (state === 2) {             // ✅ ОПЛАЧЕНО
        orders[orderId].status = 'paid';
        orders[orderId].paidAt = Date.now();
        saveOrders();
        stopPolling(orderId);
        console.log(`✅ Заказ ${orderId} ОПЛАЧЕН!`);
      } else if (state === -1 || state === -2) {  // ❌ ОТМЕНЕНО
        orders[orderId].status = 'cancelled';
        saveOrders();
        stopPolling(orderId);
        console.log(`❌ Заказ ${orderId} отменён`);
      }
    } catch(e) {
      console.warn(`[Polling] Ошибка:`, e.message);
    }
  }, 3000);

  activePollings[orderId] = interval;

  // Автостоп через 30 минут
  setTimeout(() => {
    if (activePollings[orderId]) {
      stopPolling(orderId);
      console.log(`[Polling] ⏰ Таймаут 30 мин для заказа ${orderId}`);
    }
  }, 30 * 60 * 1000);
}

function stopPolling(orderId) {
  if (activePollings[orderId]) {
    clearInterval(activePollings[orderId]);
    delete activePollings[orderId];
  }
}

// ═══════════════════════════════════════════
//  API 1: Генерация ссылки на оплату
//  POST /api/payme/subscribe
//  Фронтенд → Сервер → возвращает ссылку
// ═══════════════════════════════════════════
app.post('/api/payme/subscribe', (req, res) => {
  try {
    const { amount, orderId } = req.body;
    if (!amount || !orderId)
      return res.status(400).json({ error: 'Нужны amount и orderId' });

    const payAmount = amount * 100; // сумы → тийины

    orders[orderId] = {
      amount:        payAmount,
      status:        'waiting',
      transactionId: null,
      createdAt:     Date.now(),
      paidAt:        null
    };
    saveOrders();

    const qs         = `m=${MERCHANT_ID};ac.order_id=${orderId};a=${payAmount}`;
    const base64     = Buffer.from(qs).toString('base64').replace(/\s/g,'');
    const redirectUrl = `https://checkout.paycom.uz/${base64}`;

    console.log(`[Payme] Создан заказ ${orderId} на ${amount} сум`);
    res.json({ redirectUrl, orderId });

    // Через 5 сек запускаем polling
    // (даём время юзеру перейти в Payme и создать транзакцию)
    setTimeout(() => startPolling(orderId), 5000);

  } catch(err) {
    console.error(err);
    res.status(500).json({ error: 'Server Error' });
  }
});

// ═══════════════════════════════════════════
//  API 2: Статус заказа для фронтенда
//  GET /api/order-status/:orderId
//  Фронтенд спрашивает каждые 3 сек
// ═══════════════════════════════════════════
app.get('/api/order-status/:orderId', (req, res) => {
  const order = orders[req.params.orderId];
  if (!order) return res.status(404).json({ status: 'not_found' });
  res.json({
    status: order.status,   // "waiting" | "paid" | "cancelled"
    paidAt: order.paidAt,
    amount: order.amount
  });
});

// ═══════════════════════════════════════════
//  API 3: Сохранение transactionId от Payme
//  POST /api/payme/transaction
//  Вызывается когда Payme создаёт транзакцию
// ═══════════════════════════════════════════
app.post('/api/payme/transaction', (req, res) => {
  const { orderId, transactionId } = req.body;
  if (orders[orderId]) {
    orders[orderId].transactionId = transactionId;
    saveOrders();
    console.log(`[Transaction] Заказ ${orderId} → txId=${transactionId}`);
  }
  res.json({ ok: true });
});

// ═══════════════════════════════════════════
//  WEBHOOK от Payme (если вдруг настроишь —
//  тоже будет работать, webhook + polling =
//  двойная надёжность)
// ═══════════════════════════════════════════
app.post('/api/payme/webhook', (req, res) => {
  const { method, params, id } = req.body;
  const orderId = params?.account?.order_id;
  const order   = orders[orderId];

  if (method === 'CheckPerformTransaction') {
    if (!order) return res.json({ id, error: { code: -31050, message: { ru: 'Заказ не найден' } } });
    if (order.amount !== params.amount) return res.json({ id, error: { code: -31001, message: { ru: 'Неверная сумма' } } });
    return res.json({ id, result: { allow: true } });
  }
  if (method === 'CreateTransaction') {
    if (!order) return res.json({ id, error: { code: -31050, message: { ru: 'Заказ не найден' } } });
    orders[orderId].transactionId = params.id;
    saveOrders();
    return res.json({ id, result: { create_time: Date.now(), transaction: params.id, state: 1 } });
  }
  if (method === 'PerformTransaction') {
    if (order) { orders[orderId].status = 'paid'; orders[orderId].paidAt = Date.now(); saveOrders(); stopPolling(orderId); }
    console.log(`✅ [Webhook] Заказ ${orderId} ОПЛАЧЕН`);
    return res.json({ id, result: { transaction: params.id, perform_time: Date.now(), state: 2 } });
  }
  if (method === 'CancelTransaction') {
    if (order) { orders[orderId].status = 'cancelled'; saveOrders(); stopPolling(orderId); }
    return res.json({ id, result: { transaction: params?.id||'', cancel_time: Date.now(), state: -1 } });
  }
  if (method === 'CheckTransaction') {
    if (!order) return res.json({ id, error: { code: -31003, message: { ru: 'Не найдено' } } });
    const stateMap = { waiting: 1, paid: 2, cancelled: -1 };
    return res.json({ id, result: { create_time: order.createdAt, perform_time: order.paidAt||0, cancel_time: 0, transaction: order.transactionId||'', state: stateMap[order.status]||1, reason: null } });
  }
  return res.json({ id, error: { code: -32601, message: { ru: 'Метод не найден' } } });
});

// ═══════════════════════════════════════════
//  СТАРТ
// ═══════════════════════════════════════════
app.listen(PORT, () => {
  console.log(`🚀 Сервер запущен: http://localhost:${PORT}`);
  console.log(`🔑 Вставь PAYME_KEY в начале файла!`);
});
