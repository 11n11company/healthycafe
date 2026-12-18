import React, { useState, useEffect, useReducer, useRef } from 'react';
import { Modal } from '../common/Modal';
import { Alert } from '../common/Alert';
import { Check, Printer, Search, UserPlus, X } from 'lucide-react';
import { api, generateUUID, getToken } from '../../services/api';
import {
  validateCheckoutPhoneInput,
  maskCheckoutPhone,
  buildCheckoutCustomerFields,
  createInitialCustomerCheckoutState,
  checkoutCustomerReducer
} from '../../utils/checkoutCustomer';
import {
  createInitialCheckoutRewardState,
  checkoutRewardReducer,
  isZeroPayableWithReward,
  formatCheckoutRewardSummary
} from '../../utils/checkoutReward';
import { computeGroupHeadcountBreakdown } from '../../utils/groupCheckin';

/**
 * Pixel-accurate SVG icons conforming to 8it Cafe Complete Payment modal design
 */
function CashNotesIcon({ className = '', ...props }) {
  return (
    <svg
      className={className}
      width="26"
      height="26"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      {...props}
    >
      <rect x="2" y="6" width="20" height="12" rx="2" />
      <circle cx="12" cy="12" r="2.5" />
      <path d="M6 12h.01M18 12h.01" />
    </svg>
  );
}

function UpiPhoneIcon({ className = '', ...props }) {
  return (
    <svg
      className={className}
      width="26"
      height="26"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      {...props}
    >
      <rect x="5.5" y="2" width="13" height="20" rx="2" ry="2" />
      <rect x="9.5" y="7.5" width="2" height="2" fill="currentColor" stroke="none" />
      <rect x="12.5" y="7.5" width="2" height="2" fill="currentColor" stroke="none" />
      <rect x="9.5" y="10.5" width="2" height="2" fill="currentColor" stroke="none" />
      <rect x="12.5" y="10.5" width="2" height="2" fill="currentColor" stroke="none" />
      <line x1="10" y1="18.5" x2="14" y2="18.5" />
    </svg>
  );
}

function CardOutlineIcon({ className = '', ...props }) {
  return (
    <svg
      className={className}
      width="26"
      height="26"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      {...props}
    >
      <rect x="2" y="5" width="20" height="14" rx="2.5" />
      <line x1="2" y1="10" x2="22" y2="10" />
    </svg>
  );
}

/**
 * Format Indian Currency with standard comma separation
 */
function formatINR(amount) {
  const num = Number(amount || 0);
  return '₹' + num.toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  });
}

export function CheckoutModal({
  isOpen,
  onClose,
  cartItems = [],
  calculation = null,
  onCheckoutSuccess,
  onRefreshCalculation = null,
  activeDraftInvoiceId = null,
  activeDraftInvoiceNumber = null,
  activeTableSessionId = null,
  orderType = 'PARCEL',
  parcelOrderNumber = null
}) {
  const [rewardState, dispatchReward] = useReducer(
    checkoutRewardReducer,
    undefined,
    createInitialCheckoutRewardState
  );
  const rewardSeqRef = useRef(0);
  const effectiveCalculation = rewardState.quotedCalculation || calculation;
  const grandTotal = Number(effectiveCalculation?.grandTotal || 0);
  const isZeroPayable = isZeroPayableWithReward(effectiveCalculation, rewardState.selectedRewardId);

  const [isSplitMode, setIsSplitMode] = useState(false);
  const [splitRows, setSplitRows] = useState([]);

  const [customerName, setCustomerName] = useState('');
  const [custState, dispatchCustomer] = useReducer(
    checkoutCustomerReducer,
    undefined,
    createInitialCustomerCheckoutState
  );
  const lookupSeqRef = useRef(0);
  const registerLockRef = useRef(false);
  const [paymentMethod, setPaymentMethod] = useState('CASH'); // 'CASH', 'UPI', 'CARD'
  const [cashTendered, setCashTendered] = useState('');
  const [upiRef, setUpiRef] = useState('');
  const [cardRef, setCardRef] = useState('');

  const [showOrderSummary, setShowOrderSummary] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);

  // KOT payment guard inside modal
  const [kotDispatchRequired, setKotDispatchRequired] = useState(false);
  const [isSendingKot, setIsSendingKot] = useState(false);
  const [kotError, setKotError] = useState(null);
  const [kotQueuedNotice, setKotQueuedNotice] = useState(null);

  // Bill-specific Rewards QR options
  const [groupSettings, setGroupSettings] = useState(null);
  const [groupQrEnabled, setGroupQrEnabled] = useState(false);
  const [groupTotalSize, setGroupTotalSize] = useState(3);
  const [groupValidityMinutes, setGroupValidityMinutes] = useState(5);
  const [customerLoyaltySummary, setCustomerLoyaltySummary] = useState(null);

  // Idempotency key generated uniquely when modal opens
  const [idempotencyKey, setIdempotencyKey] = useState('');

  useEffect(() => {
    if (!isOpen) return undefined;
    let cancelled = false;
    setIdempotencyKey(generateUUID());
    setCustomerName('');
    lookupSeqRef.current += 1;
    registerLockRef.current = false;
    dispatchCustomer({ type: 'RESET' });
    rewardSeqRef.current += 1;
    dispatchReward({ type: 'RESET' });
    setPaymentMethod('CASH');
    setUpiRef('');
    setCardRef('');
    setIsSplitMode(false);
    setKotDispatchRequired(false);
    setIsSendingKot(false);
    setKotError(null);
    setShowOrderSummary(false);
    setError(null);
    setLoading(false);
    setGroupSettings(null);
    setGroupQrEnabled(false);
    setGroupTotalSize(3);
    setGroupValidityMinutes(5);
    setCustomerLoyaltySummary(null);

    api.groupCheckin?.getSettings?.()
      .then((res) => {
        if (cancelled) return;
        const settingsData = res?.data || res || null;
        setGroupSettings(settingsData);
        if (settingsData?.group_checkin_enabled) {
          setGroupQrEnabled(settingsData.auto_generate_bill_qr !== false);
          const maxCap = Math.max(2, Number(settingsData.max_participants_per_invoice || 6));
          setGroupTotalSize(Math.min(maxCap, 3));
          const defaultMins = Math.min(120, Math.max(1, Number(settingsData.qr_validity_minutes || 5)));
          setGroupValidityMinutes(defaultMins);
        }
      })
      .catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [isOpen]);

  useEffect(() => {
    if (isOpen) {
      setCashTendered(grandTotal > 0 ? grandTotal.toFixed(2) : '');
      const half = grandTotal > 0 ? (grandTotal / 2).toFixed(2) : '0.00';
      const rem = grandTotal > 0 ? (grandTotal - parseFloat(half)).toFixed(2) : '0.00';
      setSplitRows([
        { id: '1', method: 'CASH', amount: half, tenderedAmount: half, ref: '' },
        { id: '2', method: 'UPI', amount: rem, tenderedAmount: rem, ref: '' }
      ]);
    }
  }, [isOpen, grandTotal]);

  const handleCustomerLookup = async (overridePhone = null) => {
    const raw = overridePhone !== null ? overridePhone : custState.phoneInput;
    if (typeof raw === 'string' && raw.trim().startsWith('HCID:')) {
      const seq = ++lookupSeqRef.current;
      dispatchCustomer({ type: 'LOOKUP_START', seq });
      try {
        const res = await api.customerPortalAdmin.identifyCustomer(raw.trim());
        const found = res?.data?.customer;
        if (!found || !found.id) {
          dispatchCustomer({ type: 'LOOKUP_NOT_FOUND', seq });
          return;
        }
        dispatchCustomer({
          type: 'LOOKUP_FOUND_ACTIVE',
          seq,
          customer: {
            id: found.id,
            full_name: found.name,
            phone_masked: found.phone_masked,
            is_active: true
          }
        });
      } catch (err) {
        dispatchCustomer({
          type: 'LOOKUP_ERROR',
          seq,
          message: err?.message || 'Customer ID QR token is invalid or expired.'
        });
      }
      return;
    }

    const validation = validateCheckoutPhoneInput(raw);
    if (!validation.valid) {
      lookupSeqRef.current += 1;
      dispatchCustomer({ type: 'SET_INVALID_PHONE', message: validation.error });
      return;
    }

    const seq = ++lookupSeqRef.current;
    dispatchCustomer({ type: 'LOOKUP_START', seq });

    try {
      const res = await api.customers.lookup(validation.normalized);
      const found = res?.data || res;
      if (!found || !found.id) {
        dispatchCustomer({ type: 'LOOKUP_NOT_FOUND', seq });
        return;
      }
      if (found.is_active === false) {
        dispatchCustomer({ type: 'LOOKUP_FOUND_INACTIVE', seq, customer: found });
        return;
      }
      dispatchCustomer({
        type: 'LOOKUP_FOUND_ACTIVE',
        seq,
        customer: {
          id: found.id,
          full_name: found.full_name,
          phone_masked: found.phone_masked || maskCheckoutPhone(validation.normalized),
          is_active: true
        }
      });
    } catch (err) {
      if (err?.status === 404 || err?.code === 'CUSTOMER_NOT_FOUND') {
        dispatchCustomer({ type: 'LOOKUP_NOT_FOUND', seq });
      } else {
        dispatchCustomer({
          type: 'LOOKUP_ERROR',
          seq,
          message: err?.message || 'Customer lookup failed. Clear customer selection to continue anonymously.'
        });
      }
    }
  };

  const handleOpenCustomerRegister = () => {
    dispatchCustomer({
      type: 'OPEN_REGISTER',
      initialName: customerName.trim()
    });
  };

  const handleCustomerRegister = async (e) => {
    if (e && typeof e.preventDefault === 'function') e.preventDefault();
    if (registerLockRef.current || custState.isRegistering) return;

    const cleanName = custState.registerName.trim();
    if (cleanName.length < 2 || cleanName.length > 150) {
      dispatchCustomer({
        type: 'REGISTER_ERROR',
        message: 'Customer name must be between 2 and 150 characters.'
      });
      return;
    }

    const validation = validateCheckoutPhoneInput(custState.phoneInput);
    if (!validation.valid) {
      dispatchCustomer({ type: 'REGISTER_ERROR', message: validation.error });
      return;
    }

    registerLockRef.current = true;
    dispatchCustomer({ type: 'REGISTER_START' });

    try {
      const res = await api.customers.create({
        fullName: cleanName,
        phone: validation.normalized,
        registrationSource: 'POS_CHECKOUT',
        loyaltyConsent: Boolean(custState.registerLoyaltyConsent),
        whatsappConsent: Boolean(custState.registerWhatsappConsent)
      });
      const created = res?.data || res;
      lookupSeqRef.current += 1;
      dispatchCustomer({
        type: 'REGISTER_SUCCESS',
        customer: {
          id: created.id,
          full_name: created.full_name || cleanName,
          phone_masked: created.phone_masked || maskCheckoutPhone(created.phone_e164 || validation.normalized),
          is_active: created.is_active !== false
        }
      });
    } catch (err) {
      if (err?.status === 409 || err?.code === 'DUPLICATE_CUSTOMER') {
        dispatchCustomer({
          type: 'REGISTER_DUPLICATE',
          message: err?.message || 'This mobile number is already registered. Use existing customer below.'
        });
      } else {
        dispatchCustomer({
          type: 'REGISTER_ERROR',
          message: err?.message || 'Unable to register customer. Please check details and try again.'
        });
      }
    } finally {
      registerLockRef.current = false;
    }
  };

  const handleClearCustomer = () => {
    lookupSeqRef.current += 1;
    registerLockRef.current = false;
    dispatchCustomer({ type: 'CLEAR_CUSTOMER' });
    rewardSeqRef.current += 1;
    dispatchReward({ type: 'RESET' });
  };

  useEffect(() => {
    const selectedId = custState.selectedCustomer?.id;
    const seq = ++rewardSeqRef.current;
    if (!isOpen || !selectedId) {
      dispatchReward({ type: 'RESET' });
      setCustomerLoyaltySummary(null);
      return;
    }
    dispatchReward({ type: 'LOAD_START' });
    api.customers.getCheckoutRewards(selectedId)
      .then((res) => {
        if (seq !== rewardSeqRef.current) return;
        const payload = res?.data || res;
        dispatchReward({ type: 'LOAD_SUCCESS', rewards: payload?.items || [] });
        setCustomerLoyaltySummary({
          points_balance: Number(payload?.points_balance ?? 0),
          streak: payload?.streak || null
        });
      })
      .catch((err) => {
        if (seq !== rewardSeqRef.current) return;
        dispatchReward({ type: 'LOAD_ERROR', error: err?.message || 'Unable to load customer rewards.' });
      });
  }, [isOpen, custState.selectedCustomer?.id]);

  const handleSelectReward = async (reward) => {
    if (!custState.selectedCustomer?.id || !reward?.id) return;
    if (rewardState.selectedRewardId === reward.id) {
      dispatchReward({ type: 'CLEAR_SELECTION' });
      return;
    }
    const seq = ++rewardSeqRef.current;
    dispatchReward({ type: 'QUOTE_START', rewardId: reward.id });
    try {
      const itemsPayload = cartItems.map((item) => ({
        productId: item.product.id,
        quantity: item.quantity,
        discountAmount: item.discountAmount || 0
      }));
      const res = await api.billing.calculateCartPreview(itemsPayload, null, {
        customerId: custState.selectedCustomer.id,
        rewardId: reward.id
      });
      if (seq !== rewardSeqRef.current) return;
      const calcData = res?.data || res;
      dispatchReward({ type: 'QUOTE_SUCCESS', rewardId: reward.id, calculation: calcData });
    } catch (err) {
      if (seq !== rewardSeqRef.current) return;
      dispatchReward({ type: 'QUOTE_ERROR', error: err?.message || 'Reward cannot be applied to this order.' });
    }
  };

  const handleRemoveReward = () => {
    rewardSeqRef.current += 1;
    dispatchReward({ type: 'CLEAR_SELECTION' });
  };

  // Single cash change calculation
  const cashTenderedNum = parseFloat(cashTendered) || 0;
  const cashChangeDue = Math.max(0, cashTenderedNum - grandTotal);
  const isCashInsufficient = paymentMethod === 'CASH' && cashTenderedNum < grandTotal;

  // Split calculations
  const splitAllocated = splitRows.reduce((sum, r) => sum + (parseFloat(r.amount) || 0), 0);
  const splitRemaining = Math.round((grandTotal - splitAllocated) * 100) / 100;
  const isSplitBalanced = Math.abs(splitRemaining) < 0.009;
  const hasInvalidSplitAmount = splitRows.some(r => (parseFloat(r.amount) || 0) <= 0);
  const hasCashShortageInSplit = splitRows.some(
    r => r.method === 'CASH' && ((parseFloat(r.tenderedAmount) || parseFloat(r.amount) || 0) < (parseFloat(r.amount) || 0))
  );

  const addSplitRow = () => {
    const unallocated = Math.max(0, splitRemaining).toFixed(2);
    setSplitRows([
      ...splitRows,
      {
        id: generateUUID(),
        method: 'CARD',
        amount: unallocated,
        tenderedAmount: unallocated,
        ref: ''
      }
    ]);
  };

  const removeSplitRow = (id) => {
    if (splitRows.length <= 1) return;
    setSplitRows(splitRows.filter(r => r.id !== id));
  };

  const updateSplitRow = (id, field, value) => {
    setSplitRows(splitRows.map(r => {
      if (r.id !== id) return r;
      const updated = { ...r, [field]: value };
      if (field === 'amount' && r.method !== 'CASH') {
        updated.tenderedAmount = value;
      }
      return updated;
    }));
  };

  const fillRemainingOnRow = (id) => {
    setSplitRows(splitRows.map(r => {
      if (r.id !== id) return r;
      const currentAmt = parseFloat(r.amount) || 0;
      const newAmt = Math.max(0, currentAmt + splitRemaining).toFixed(2);
      return {
        ...r,
        amount: newAmt,
        tenderedAmount: r.method === 'CASH'
          ? (parseFloat(r.tenderedAmount) >= parseFloat(newAmt) ? r.tenderedAmount : newAmt)
          : newAmt
      };
    }));
  };

  // Quick cash denomination chips: Exact, ₹50, ₹100, ₹200, ₹500, ₹2000
  const applyQuickCash = (amount) => {
    setCashTendered(Number(amount).toFixed(2));
  };

  const handleCheckout = async () => {
    setError(null);
    setLoading(true);

    try {
      const activeToken = getToken();
      if (!activeToken) {
        throw new Error('Your cashier session has expired or you are not signed in. Please log in again to complete checkout.');
      }

      let tenders = [];

      if (isZeroPayable) {
        tenders = [];
      } else if (isSplitMode) {
        if (!isSplitBalanced) {
          throw new Error(`Split tender total (${formatINR(splitAllocated)}) must match invoice total (${formatINR(grandTotal)}). Difference: ${formatINR(Math.abs(splitRemaining))}`);
        }
        if (hasInvalidSplitAmount) {
          throw new Error('All split tender amounts must be greater than ₹0.00.');
        }
        if (hasCashShortageInSplit) {
          throw new Error('Cash tendered amount cannot be less than the split amount.');
        }

        tenders = splitRows.map(r => {
          const amt = (parseFloat(r.amount) || 0).toFixed(2);
          const tAmt = r.method === 'CASH'
            ? (parseFloat(r.tenderedAmount) || parseFloat(r.amount) || 0).toFixed(2)
            : amt;
          const tenderObj = {
            payment_method: r.method,
            amount: amt,
            tendered_amount: tAmt,
            verification_status: 'RECORDED'
          };
          if (r.ref && r.ref.trim()) {
            tenderObj.transaction_reference = r.ref.trim();
          }
          return tenderObj;
        });
      } else {
        if (paymentMethod === 'CASH') {
          if (cashTenderedNum < grandTotal) {
            throw new Error(`Tendered cash (${formatINR(cashTenderedNum)}) is less than total amount (${formatINR(grandTotal)})`);
          }
          tenders.push({
            payment_method: 'CASH',
            amount: grandTotal.toFixed(2),
            tendered_amount: cashTenderedNum.toFixed(2),
            verification_status: 'RECORDED'
          });
        } else if (paymentMethod === 'UPI') {
          tenders.push({
            payment_method: 'UPI',
            amount: grandTotal.toFixed(2),
            tendered_amount: grandTotal.toFixed(2),
            transaction_reference: upiRef.trim() || null,
            verification_status: 'RECORDED'
          });
        } else if (paymentMethod === 'CARD') {
          tenders.push({
            payment_method: 'CARD',
            amount: grandTotal.toFixed(2),
            tendered_amount: grandTotal.toFixed(2),
            transaction_reference: cardRef.trim() || null,
            verification_status: 'RECORDED'
          });
        }
      }

      let settledInvoice = null;
      const cleanCustomerName = customerName.trim() || null;
      const { customerId: selectedCustomerId, customerName: resolvedCustomerName } =
        buildCheckoutCustomerFields(custState.selectedCustomer, cleanCustomerName);
      const selectedRewardId = rewardState.selectedRewardId || null;

      const hasPrimaryCustomer = Boolean(selectedCustomerId);
      const groupHeadcount = computeGroupHeadcountBreakdown({
        totalGroupSize: groupTotalSize,
        hasPrimaryCustomer,
        maxParticipants: groupSettings?.max_participants_per_invoice || 20
      });
      const safeValidityMinutes = Math.max(1, Math.min(120, parseInt(groupValidityMinutes, 10) || 5));
      const requestedGroupPayload = (groupQrEnabled && groupSettings?.group_checkin_enabled)
        ? {
            enabled: true,
            totalGroupSize: groupHeadcount.totalGroupSize,
            guestsCount: groupHeadcount.additionalGuestSlots,
            validityMinutes: safeValidityMinutes
          }
        : null;

      // If checking out an active table dining session
      if (activeTableSessionId) {
        const checkoutRes = await api.tables.checkout(
          activeTableSessionId,
          {
            tenders,
            ...(selectedCustomerId ? { customerId: selectedCustomerId } : {}),
            ...(selectedRewardId ? { rewardId: selectedRewardId } : {}),
            ...(requestedGroupPayload ? { groupCheckin: requestedGroupPayload } : {}),
            customerName: resolvedCustomerName
          },
          idempotencyKey
        );
        settledInvoice = checkoutRes.data?.invoice || checkoutRes.invoice || checkoutRes.data || checkoutRes;
      } else if (activeDraftInvoiceId) {
        // If checking out an existing resumed draft invoice
        const checkoutRes = await api.billing.checkoutInvoice(
          activeDraftInvoiceId,
          {
            tenders,
            customerId: selectedCustomerId,
            customerName: resolvedCustomerName,
            ...(requestedGroupPayload ? { groupCheckin: requestedGroupPayload } : {})
          },
          idempotencyKey
        );
        settledInvoice = checkoutRes.data || checkoutRes;
      } else {
        // Create immediate settled invoice
        const itemsPayload = cartItems.map((item) => ({
          productId: item.product.id,
          quantity: item.quantity,
          discountAmount: item.discountAmount || 0
        }));

        const invoiceRes = await api.billing.createInvoice(
          {
            items: itemsPayload,
            tenders,
            orderType: orderType || 'PARCEL',
            parcelOrderNumber: parcelOrderNumber || null,
            ...(selectedCustomerId ? { customerId: selectedCustomerId } : {}),
            ...(selectedRewardId ? { rewardId: selectedRewardId } : {}),
            customerName: resolvedCustomerName,
            ...(requestedGroupPayload ? { groupCheckin: requestedGroupPayload } : {})
          },
          idempotencyKey
        );
        settledInvoice = invoiceRes.data || invoiceRes;
      }

      if (settledInvoice) {
        if (!settledInvoice.id && settledInvoice.invoice_id) {
          settledInvoice.id = settledInvoice.invoice_id;
        }
        let createdGroupSession = settledInvoice.group_checkin_session || null;
        let groupOtpError = settledInvoice.group_checkin_error || null;
        if (requestedGroupPayload && !createdGroupSession && !groupOtpError && settledInvoice.id && api.groupCheckin?.createSession) {
          try {
            const groupRes = await api.groupCheckin.createSession(settledInvoice.id, {
              totalGroupSize: requestedGroupPayload.totalGroupSize,
              guestsCount: requestedGroupPayload.guestsCount,
              validityMinutes: requestedGroupPayload.validityMinutes,
              requireOtp: true
            });
            createdGroupSession = groupRes?.data || groupRes || null;
          } catch (groupErr) {
            groupOtpError = groupErr?.message || 'Bill settled safely, but Group Loyalty OTP creation failed.';
          }
        }
        handleClearCustomer();
        setCustomerName('');
        window.dispatchEvent(new CustomEvent('sale_completed', { detail: settledInvoice }));
        onCheckoutSuccess(settledInvoice, createdGroupSession, groupOtpError, requestedGroupPayload);
      }
    } catch (err) {
      if (err.code === 'KOT_DISPATCH_REQUIRED') {
        setKotDispatchRequired(true);
        setError('Kitchen ticket has not been sent. Please send the KOT before completing payment.');
      } else if (err.code === 'TOTAL_TENDER_MISMATCH' && onRefreshCalculation) {
        if (rewardState.selectedRewardId) {
          dispatchReward({ type: 'CLEAR_SELECTION' });
        }
        onRefreshCalculation();
        setError('Order items changed and the bill total has been refreshed. Please review the updated total and try again.');
      } else {
        setError(err.message || 'Checkout failed. Please try again.');
      }
    } finally {
      setLoading(false);
    }
  };

  const handleSendKotFromCheckout = async () => {
    setIsSendingKot(true);
    setKotError(null);
    setKotQueuedNotice(null);
    try {
      const payload = {
        parcelOrderNumber,
        invoiceId: activeDraftInvoiceId || null,
        items: cartItems.map((i) => ({
          productId: i.product.id,
          quantity: i.quantity,
          notes: i.notes || null
        }))
      };
      const res = await api.kot.sendParcelKot(payload);
      if (res?.data?.printerOnline === false || (res?.data?.message && res.data.message.includes('waiting for kitchen printer'))) {
        setKotQueuedNotice('KOT queued — waiting for kitchen printer');
        setTimeout(() => {
          setKotDispatchRequired(false);
          setKotError(null);
          setError(null);
          setKotQueuedNotice(null);
        }, 1200);
      } else {
        setKotDispatchRequired(false);
        setKotError(null);
        setError(null);
      }
      // After successful KOT dispatch, allow payment to continue
    } catch (err) {
      setKotError(err.message || 'Kitchen printer is unavailable. Please check kitchen printer connection and retry.');
    } finally {
      setIsSendingKot(false);
    }
  };

  const hasUnresolvedCustomerState =
    custState.status === 'loading' ||
    custState.status === 'registering' ||
    custState.status === 'inactive' ||
    custState.status === 'error' ||
    custState.status === 'duplicate_conflict';

  const isCheckoutDisabled =
    loading ||
    isSendingKot ||
    kotDispatchRequired ||
    rewardState.quoting ||
    hasUnresolvedCustomerState ||
    (!isZeroPayable && !isSplitMode && paymentMethod === 'CASH' && isCashInsufficient) ||
    (!isZeroPayable && isSplitMode && (!isSplitBalanced || hasInvalidSplitAmount || hasCashShortageInSplit));

  const PAYMENT_MODES = [
    { id: 'CASH', label: 'Cash', icon: CashNotesIcon },
    { id: 'UPI', label: 'UPI', icon: UpiPhoneIcon },
    { id: 'CARD', label: 'Card', icon: CardOutlineIcon }
  ];

  const QUICK_CASH = [50, 100, 200, 500, 2000];
  const isExact = Math.abs(cashTenderedNum - grandTotal) < 0.005;

  return (
    <Modal
      isOpen={isOpen}
      onClose={loading ? undefined : onClose}
      title="Complete Payment"
      className="checkout-modal"
      maxWidth="580px"
      footer={
        <div className="pay-footer">
          <button type="button" className="pay-btn pay-btn--cancel" onClick={onClose} disabled={loading}>
            Cancel
          </button>
          <button
            type="button"
            className="pay-btn pay-btn--primary"
            onClick={handleCheckout}
            disabled={isCheckoutDisabled}
          >
            <Printer className="ui-icon" aria-hidden="true" />
            {loading ? (
              <span>Printing Bill...</span>
            ) : (
              <span>Print Bill</span>
            )}
          </button>
        </div>
      }
    >
      <div className="pay-body">
        {kotDispatchRequired ? (
          <div style={{ marginBottom: '16px', border: '1px solid #f59e0b', borderRadius: '8px', padding: '14px', background: '#fffbeb' }}>
            <Alert
              type="warning"
              message="Kitchen ticket has not been sent. Please send the KOT before completing payment."
            />
            {kotError && (
              <div style={{ marginTop: '10px' }}>
                <Alert type="error" title="Kitchen Printer Error" message={kotError} />
              </div>
            )}
            {kotQueuedNotice && (
              <div style={{ marginTop: '10px' }}>
                <Alert type="info" message={kotQueuedNotice} />
              </div>
            )}
            <div style={{ display: 'flex', gap: '10px', marginTop: '12px', justifyContent: 'flex-end' }}>
              <button
                type="button"
                className="pay-btn pay-btn--cancel"
                onClick={onClose}
                disabled={isSendingKot}
              >
                Cancel and return to order
              </button>
              <button
                type="button"
                className="pay-btn pay-btn--primary"
                onClick={handleSendKotFromCheckout}
                disabled={isSendingKot}
              >
                {isSendingKot ? 'Sending KOT...' : (kotError ? 'Retry Send to KOT' : 'Send to KOT')}
              </button>
            </div>
          </div>
        ) : (
          error && <Alert type="error" message={error} />
        )}

        {/* Total payable */}
        <div className="pay-total">
          <span>Total Payable</span>
          <strong>{formatINR(grandTotal)}</strong>
        </div>

        {/* Customer Association & Optional Name: directly below Total Payable and above Single Payment / Split Tender Payment selector */}
        <div
          className="customer-name-field"
          style={{
            marginBottom: '14px',
            padding: '12px',
            borderRadius: '10px',
            border: '1px solid #E2E8F0',
            backgroundColor: '#F8FAFC'
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px', gap: '8px', flexWrap: 'wrap' }}>
            <span style={{ fontSize: '0.82rem', fontWeight: 700, color: '#1E293B' }}>
              Customer (Optional)
            </span>
            {custState.status !== 'idle' && (
              <button
                type="button"
                onClick={handleClearCustomer}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '4px',
                  fontSize: '0.75rem',
                  fontWeight: 600,
                  color: '#475569',
                  background: '#FFFFFF',
                  border: '1px solid #CBD5E1',
                  borderRadius: '6px',
                  padding: '3px 8px',
                  cursor: 'pointer'
                }}
              >
                <X size={13} aria-hidden="true" />
                {custState.status === 'selected' ? 'Remove Customer' : 'Clear'}
              </button>
            )}
          </div>

          {custState.status === 'selected' && custState.selectedCustomer ? (
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '10px',
                padding: '10px 12px',
                borderRadius: '8px',
                backgroundColor: '#EBF8EE',
                border: '1px solid #86EFAC',
                flexWrap: 'wrap'
              }}
            >
              <div>
                <div style={{ fontSize: '0.92rem', fontWeight: 700, color: '#0A3D29' }}>
                  {custState.selectedCustomer.full_name}
                </div>
                <div style={{ fontSize: '0.78rem', color: '#166534' }}>
                  {custState.selectedCustomer.phone_masked}
                </div>
              </div>
              <span
                style={{
                  fontSize: '0.72rem',
                  fontWeight: 700,
                  padding: '3px 8px',
                  borderRadius: '999px',
                  backgroundColor: '#0A3D29',
                  color: '#FFFFFF'
                }}
              >
                Linked to Bill
              </span>
            </div>
          ) : (
            <>
              <div style={{ display: 'flex', gap: '8px', alignItems: 'stretch', marginBottom: '8px', flexWrap: 'wrap' }}>
                <input
                  id="checkout-customer-phone"
                  type="tel"
                  inputMode="tel"
                  className="input"
                  value={custState.phoneInput}
                  onChange={(e) => dispatchCustomer({ type: 'SET_PHONE_INPUT', phoneInput: e.target.value })}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      handleCustomerLookup();
                    }
                  }}
                  placeholder="Customer mobile (e.g. 9876543210)"
                  aria-label="Customer mobile number"
                  disabled={custState.status === 'loading' || custState.isRegistering}
                  style={{
                    flex: '1 1 180px',
                    minHeight: '42px',
                    padding: '8px 12px',
                    fontSize: '0.9rem',
                    borderRadius: '8px',
                    border: '1px solid #CBD5E1',
                    backgroundColor: '#FFFFFF',
                    boxSizing: 'border-box'
                  }}
                />
                <button
                  type="button"
                  onClick={() => handleCustomerLookup()}
                  disabled={custState.status === 'loading' || custState.isRegistering}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: '6px',
                    minHeight: '42px',
                    padding: '8px 14px',
                    borderRadius: '8px',
                    border: '1px solid #0A3D29',
                    backgroundColor: '#0A3D29',
                    color: '#FFFFFF',
                    fontWeight: 700,
                    fontSize: '0.85rem',
                    cursor: custState.status === 'loading' ? 'wait' : 'pointer'
                  }}
                >
                  <Search size={15} aria-hidden="true" />
                  {custState.status === 'loading' ? 'Searching...' : 'Find'}
                </button>
              </div>

              {custState.status === 'invalid_phone' && custState.statusMessage && (
                <div style={{ fontSize: '0.8rem', color: '#DC2626', marginBottom: '8px', fontWeight: 500 }}>
                  {custState.statusMessage}
                </div>
              )}

              {custState.status === 'inactive' && custState.statusMessage && (
                <div
                  style={{
                    padding: '8px 10px',
                    borderRadius: '8px',
                    backgroundColor: '#FEF3C7',
                    border: '1px solid #F59E0B',
                    color: '#92400E',
                    fontSize: '0.8rem',
                    marginBottom: '8px',
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: '8px',
                    flexWrap: 'wrap'
                  }}
                >
                  <span>{custState.statusMessage}</span>
                  <button
                    type="button"
                    onClick={handleClearCustomer}
                    style={{
                      padding: '4px 10px',
                      borderRadius: '6px',
                      border: '1px solid #D97706',
                      backgroundColor: '#FFFFFF',
                      color: '#92400E',
                      fontWeight: 700,
                      fontSize: '0.75rem',
                      cursor: 'pointer'
                    }}
                  >
                    Continue Anonymous
                  </button>
                </div>
              )}

              {custState.status === 'error' && custState.statusMessage && (
                <div
                  style={{
                    padding: '8px 10px',
                    borderRadius: '8px',
                    backgroundColor: '#FEF2F2',
                    border: '1px solid #FECACA',
                    color: '#B91C1C',
                    fontSize: '0.8rem',
                    marginBottom: '8px',
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: '8px',
                    flexWrap: 'wrap'
                  }}
                >
                  <span>{custState.statusMessage}</span>
                  <button
                    type="button"
                    onClick={handleClearCustomer}
                    style={{
                      padding: '4px 10px',
                      borderRadius: '6px',
                      border: '1px solid #FCA5A5',
                      backgroundColor: '#FFFFFF',
                      color: '#B91C1C',
                      fontWeight: 700,
                      fontSize: '0.75rem',
                      cursor: 'pointer'
                    }}
                  >
                    Clear & Continue Anonymous
                  </button>
                </div>
              )}

              {custState.status === 'not_found' && (
                <div
                  style={{
                    padding: '8px 10px',
                    borderRadius: '8px',
                    backgroundColor: '#FFFFFF',
                    border: '1px solid #CBD5E1',
                    marginBottom: '8px',
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: '8px',
                    flexWrap: 'wrap'
                  }}
                >
                  <span style={{ fontSize: '0.8rem', color: '#475569' }}>
                    {custState.statusMessage}
                  </span>
                  <button
                    type="button"
                    onClick={handleOpenCustomerRegister}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '5px',
                      padding: '6px 10px',
                      borderRadius: '6px',
                      border: '1px solid #0A3D29',
                      backgroundColor: '#EBF8EE',
                      color: '#0A3D29',
                      fontWeight: 700,
                      fontSize: '0.8rem',
                      cursor: 'pointer'
                    }}
                  >
                    <UserPlus size={14} aria-hidden="true" />
                    Register Customer
                  </button>
                </div>
              )}

              {(custState.status === 'registering' || custState.status === 'duplicate_conflict') && (
                <div
                  style={{
                    padding: '10px 12px',
                    borderRadius: '8px',
                    backgroundColor: '#FFFFFF',
                    border: '1px solid #CBD5E1',
                    marginBottom: '8px',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '8px'
                  }}
                >
                  <div style={{ fontSize: '0.8rem', fontWeight: 700, color: '#0F172A' }}>
                    Quick Customer Registration ({maskCheckoutPhone(validateCheckoutPhoneInput(custState.phoneInput).normalized || custState.phoneInput)})
                  </div>
                  {custState.registerError && (
                    <div style={{ fontSize: '0.78rem', color: '#DC2626', fontWeight: 500 }}>
                      {custState.registerError}
                    </div>
                  )}
                  <input
                    id="checkout-register-name"
                    type="text"
                    className="input"
                    value={custState.registerName}
                    onChange={(e) => dispatchCustomer({ type: 'UPDATE_REGISTER_FIELD', field: 'registerName', value: e.target.value })}
                    placeholder="Full name *"
                    disabled={custState.isRegistering}
                    style={{
                      width: '100%',
                      minHeight: '38px',
                      padding: '7px 10px',
                      fontSize: '0.88rem',
                      borderRadius: '6px',
                      border: '1px solid #CBD5E1',
                      boxSizing: 'border-box'
                    }}
                  />
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '0.78rem', color: '#475569' }}>
                    <label style={{ display: 'flex', alignItems: 'center', gap: '6px', cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={custState.registerLoyaltyConsent}
                        onChange={(e) => dispatchCustomer({ type: 'UPDATE_REGISTER_FIELD', field: 'registerLoyaltyConsent', value: e.target.checked })}
                        disabled={custState.isRegistering}
                      />
                      Loyalty program participation consent (optional)
                    </label>
                    <label style={{ display: 'flex', alignItems: 'center', gap: '6px', cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={custState.registerWhatsappConsent}
                        onChange={(e) => dispatchCustomer({ type: 'UPDATE_REGISTER_FIELD', field: 'registerWhatsappConsent', value: e.target.checked })}
                        disabled={custState.isRegistering}
                      />
                      WhatsApp updates &amp; offers consent (optional)
                    </label>
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px', flexWrap: 'wrap' }}>
                    <button
                      type="button"
                      onClick={handleClearCustomer}
                      disabled={custState.isRegistering}
                      style={{
                        padding: '6px 10px',
                        borderRadius: '6px',
                        border: '1px solid #CBD5E1',
                        backgroundColor: '#FFFFFF',
                        color: '#475569',
                        fontSize: '0.8rem',
                        fontWeight: 600,
                        cursor: 'pointer'
                      }}
                    >
                      Cancel
                    </button>
                    {custState.status === 'duplicate_conflict' ? (
                      <button
                        type="button"
                        onClick={() => handleCustomerLookup()}
                        style={{
                          padding: '6px 12px',
                          borderRadius: '6px',
                          border: 'none',
                          backgroundColor: '#0A3D29',
                          color: '#FFFFFF',
                          fontSize: '0.8rem',
                          fontWeight: 700,
                          cursor: 'pointer'
                        }}
                      >
                        Use Existing Customer
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={handleCustomerRegister}
                        disabled={custState.isRegistering}
                        style={{
                          padding: '6px 12px',
                          borderRadius: '6px',
                          border: 'none',
                          backgroundColor: '#0A3D29',
                          color: '#FFFFFF',
                          fontSize: '0.8rem',
                          fontWeight: 700,
                          cursor: custState.isRegistering ? 'wait' : 'pointer'
                        }}
                      >
                        {custState.isRegistering ? 'Saving...' : 'Save & Link Customer'}
                      </button>
                    )}
                  </div>
                </div>
              )}

              <div>
                <label
                  htmlFor="checkout-customer-name"
                  style={{
                    display: 'block',
                    fontSize: '0.78rem',
                    fontWeight: 600,
                    color: '#475569',
                    marginBottom: '4px'
                  }}
                >
                  Customer Name
                </label>
                <input
                  id="checkout-customer-name"
                  type="text"
                  className="input"
                  value={customerName}
                  onChange={(e) => setCustomerName(e.target.value)}
                  placeholder="Enter customer name (optional)"
                  style={{
                    width: '100%',
                    minHeight: '44px',
                    padding: '10px 14px',
                    fontSize: '0.95rem',
                    borderRadius: '8px',
                    border: '1px solid #CBD5E1',
                    backgroundColor: '#FFFFFF',
                    boxSizing: 'border-box'
                  }}
                />
              </div>
            </>
          )}
        </div>

        {/* Loyalty Rewards Selector (only when a registered customer is selected) */}
        {custState.selectedCustomer && (
          <div
            className="checkout-rewards-panel"
            style={{
              marginBottom: '14px',
              padding: '12px',
              borderRadius: '10px',
              border: '1px solid #D1FAE5',
              backgroundColor: '#F0FDF4'
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' }}>
              <span style={{ fontSize: '0.82rem', fontWeight: 700, color: '#065F46' }}>
                Loyalty Rewards
              </span>
              {rewardState.selectedRewardId && (
                <button
                  type="button"
                  onClick={handleRemoveReward}
                  style={{
                    fontSize: '0.75rem',
                    fontWeight: 600,
                    color: '#065F46',
                    background: '#FFFFFF',
                    border: '1px solid #A7F3D0',
                    borderRadius: '6px',
                    padding: '2px 8px',
                    cursor: 'pointer'
                  }}
                >
                  Remove Reward
                </button>
              )}
            </div>
            {customerLoyaltySummary && (
              <div style={{
                display: 'flex',
                flexWrap: 'wrap',
                gap: '10px',
                fontSize: '0.76rem',
                color: '#065F46',
                marginBottom: '8px',
                padding: '6px 8px',
                borderRadius: '6px',
                backgroundColor: '#ECFDF5',
                border: '1px solid #A7F3D0'
              }}>
                <span>Points: <strong>{customerLoyaltySummary.points_balance}</strong></span>
                {customerLoyaltySummary.streak && customerLoyaltySummary.streak.required_days > 0 && (
                  <span>
                    Visits: <strong>{customerLoyaltySummary.streak.current_streak} / {customerLoyaltySummary.streak.required_days}</strong>
                  </span>
                )}
                <span>
                  Rewards Ready: <strong>{rewardState.rewards.filter((r) => r.is_redeemable).length}</strong>
                </span>
              </div>
            )}
            {rewardState.loading ? (
              <div style={{ fontSize: '0.78rem', color: '#047857' }}>Checking eligible rewards...</div>
            ) : rewardState.error ? (
              <div style={{ fontSize: '0.78rem', color: '#B91C1C', marginBottom: '4px' }}>{rewardState.error}</div>
            ) : null}
            {!rewardState.loading && rewardState.rewards.length === 0 && !rewardState.error && (
              <div style={{ fontSize: '0.78rem', color: '#475569' }}>No rewards available for this customer.</div>
            )}
            {rewardState.rewards.length > 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                {rewardState.rewards.map((rw) => {
                  const isSelected = rewardState.selectedRewardId === rw.id;
                  return (
                    <button
                      key={rw.id}
                      type="button"
                      disabled={!rw.is_redeemable || rewardState.quoting}
                      onClick={() => handleSelectReward(rw)}
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        padding: '8px 10px',
                        borderRadius: '8px',
                        border: isSelected ? '2px solid #059669' : '1px solid #CBD5E1',
                        background: isSelected ? '#ECFDF5' : (rw.is_redeemable ? '#FFFFFF' : '#F1F5F9'),
                        opacity: rw.is_redeemable ? 1 : 0.65,
                        cursor: rw.is_redeemable ? 'pointer' : 'not-allowed',
                        textAlign: 'left',
                        width: '100%'
                      }}
                    >
                      <div>
                        <div style={{ fontSize: '0.82rem', fontWeight: 700, color: '#0F172A' }}>
                          {formatCheckoutRewardSummary(rw)}
                        </div>
                        <div style={{ fontSize: '0.72rem', color: '#475569' }}>
                          {rw.program_name} · {rw.is_redeemable ? (rw.expires_at ? `Exp ${new Date(rw.expires_at).toLocaleDateString('en-IN')}` : 'Available') : (rw.rejection_reason || rw.effective_availability)}
                        </div>
                      </div>
                      <span style={{ fontSize: '0.75rem', fontWeight: 700, color: isSelected ? '#059669' : '#334155' }}>
                        {isSelected ? 'Applied ✓' : (rw.is_redeemable ? 'Apply' : rw.effective_availability)}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
            {effectiveCalculation?.appliedReward && (
              <div style={{ marginTop: '8px', fontSize: '0.78rem', fontWeight: 600, color: '#065F46' }}>
                Applied: {effectiveCalculation.appliedReward.displayName} (Benefit {formatINR(effectiveCalculation.appliedReward.appliedBenefitAmount)})
              </div>
            )}
          </div>
        )}

        {/* Payment mode toggle: Single vs Split */}
        <div className="pay-mode-toggle" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px', marginBottom: '16px' }}>
          <button
            type="button"
            className={`pay-mode-btn ${!isSplitMode ? 'active' : ''}`}
            onClick={() => { setIsSplitMode(false); setError(null); }}
            style={{
              padding: '9px 12px',
              borderRadius: '8px',
              fontWeight: 700,
              fontSize: '0.875rem',
              border: !isSplitMode ? '2px solid #0A3D29' : '1px solid #CBD5E1',
              background: !isSplitMode ? '#EBF8EE' : '#FFFFFF',
              color: !isSplitMode ? '#0A3D29' : '#475569',
              cursor: 'pointer'
            }}
          >
            Single Payment
          </button>
          <button
            type="button"
            className={`pay-mode-btn ${isSplitMode ? 'active' : ''}`}
            onClick={() => { setIsSplitMode(true); setError(null); }}
            style={{
              padding: '9px 12px',
              borderRadius: '8px',
              fontWeight: 700,
              fontSize: '0.875rem',
              border: isSplitMode ? '2px solid #0A3D29' : '1px solid #CBD5E1',
              background: isSplitMode ? '#EBF8EE' : '#FFFFFF',
              color: isSplitMode ? '#0A3D29' : '#475569',
              cursor: 'pointer'
            }}
          >
            Split Tender Payment
          </button>
        </div>

        {isSplitMode ? (
          <div className="pay-split-section" style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
            {/* Split reconciliation badge */}
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                padding: '10px 14px',
                borderRadius: '8px',
                background: isSplitBalanced ? '#F0FDF4' : '#FEF2F2',
                border: `1px solid ${isSplitBalanced ? '#86EFAC' : '#FECACA'}`,
                fontSize: '0.875rem'
              }}
            >
              <div>
                <span style={{ color: '#475569' }}>Allocated: </span>
                <strong style={{ color: '#0F172A' }}>{formatINR(splitAllocated)}</strong>
              </div>
              <div>
                <span style={{ color: '#475569' }}>Remaining: </span>
                <strong style={{ color: isSplitBalanced ? '#15803D' : '#DC2626' }}>
                  {formatINR(Math.abs(splitRemaining))}
                  {isSplitBalanced ? ' (Balanced ✓)' : splitRemaining > 0 ? ' (Short)' : ' (Excess)'}
                </strong>
              </div>
            </div>

            {/* Split Rows */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
              {splitRows.map((row, index) => {
                const rowAmount = parseFloat(row.amount) || 0;
                const rowTendered = parseFloat(row.tenderedAmount) || rowAmount;
                const rowChange = Math.max(0, rowTendered - rowAmount);
                const isCashShort = row.method === 'CASH' && rowTendered < rowAmount;

                return (
                  <div
                    key={row.id}
                    style={{
                      padding: '12px',
                      borderRadius: '10px',
                      border: '1px solid #E2E8F0',
                      background: '#F8FAFC',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '8px'
                    }}
                  >
                    <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                      <span style={{ fontWeight: 700, fontSize: '0.8rem', color: '#64748B', minWidth: '40px' }}>
                        Split #{index + 1}
                      </span>
                      {/* Method Selector */}
                      <select
                        value={row.method}
                        onChange={(e) => updateSplitRow(row.id, 'method', e.target.value)}
                        style={{
                          padding: '6px 10px',
                          borderRadius: '6px',
                          border: '1px solid #CBD5E1',
                          fontWeight: 600,
                          fontSize: '0.85rem'
                        }}
                      >
                        <option value="CASH">Cash</option>
                        <option value="UPI">UPI</option>
                        <option value="CARD">Card</option>
                      </select>

                      {/* Amount input */}
                      <div style={{ position: 'relative', flex: 1 }}>
                        <span style={{ position: 'absolute', left: '8px', top: '7px', fontWeight: 600, color: '#64748B', fontSize: '0.85rem' }}>₹</span>
                        <input
                          type="number"
                          step="0.01"
                          min="0"
                          value={row.amount}
                          onChange={(e) => updateSplitRow(row.id, 'amount', e.target.value)}
                          placeholder="Amount"
                          style={{
                            width: '100%',
                            padding: '6px 8px 6px 22px',
                            borderRadius: '6px',
                            border: '1px solid #CBD5E1',
                            fontWeight: 700,
                            fontSize: '0.9rem'
                          }}
                        />
                      </div>

                      {/* Auto fill button if remaining > 0 */}
                      {splitRemaining > 0.009 && (
                        <button
                          type="button"
                          onClick={() => fillRemainingOnRow(row.id)}
                          style={{
                            padding: '6px 8px',
                            borderRadius: '6px',
                            border: '1px solid #0A3D29',
                            background: '#FFFFFF',
                            color: '#0A3D29',
                            fontSize: '0.75rem',
                            fontWeight: 600,
                            cursor: 'pointer',
                            whiteSpace: 'nowrap'
                          }}
                        >
                          + Balance
                        </button>
                      )}

                      {/* Remove split row */}
                      {splitRows.length > 1 && (
                        <button
                          type="button"
                          onClick={() => removeSplitRow(row.id)}
                          style={{
                            padding: '6px 10px',
                            borderRadius: '6px',
                            border: '1px solid #FCA5A5',
                            background: '#FEF2F2',
                            color: '#DC2626',
                            fontWeight: 700,
                            fontSize: '0.85rem',
                            cursor: 'pointer'
                          }}
                          title="Remove split method"
                        >
                          ✕
                        </button>
                      )}
                    </div>

                    {/* Cash details */}
                    {row.method === 'CASH' && (
                      <div style={{ display: 'flex', gap: '8px', alignItems: 'center', fontSize: '0.8rem' }}>
                        <span style={{ color: '#64748B' }}>Tendered:</span>
                        <input
                          type="number"
                          step="0.01"
                          min="0"
                          value={row.tenderedAmount}
                          onChange={(e) => updateSplitRow(row.id, 'tenderedAmount', e.target.value)}
                          style={{
                            width: '100px',
                            padding: '4px 8px',
                            borderRadius: '4px',
                            border: isCashShort ? '1px solid #DC2626' : '1px solid #CBD5E1',
                            fontWeight: 600
                          }}
                        />
                        {rowChange > 0 && (
                          <span style={{ color: '#15803D', fontWeight: 600 }}>
                            Change: {formatINR(rowChange)}
                          </span>
                        )}
                        {isCashShort && (
                          <span style={{ color: '#DC2626', fontWeight: 600 }}>
                            Short by {formatINR(rowAmount - rowTendered)}
                          </span>
                        )}
                      </div>
                    )}

                    {/* UPI Reference */}
                    {row.method === 'UPI' && (
                      <input
                        type="text"
                        value={row.ref}
                        onChange={(e) => updateSplitRow(row.id, 'ref', e.target.value)}
                        placeholder="UPI UTR / Reference (optional)"
                        style={{
                          width: '100%',
                          padding: '4px 8px',
                          borderRadius: '4px',
                          border: '1px solid #CBD5E1',
                          fontSize: '0.8rem'
                        }}
                      />
                    )}

                    {/* Card Reference */}
                    {row.method === 'CARD' && (
                      <input
                        type="text"
                        value={row.ref}
                        onChange={(e) => updateSplitRow(row.id, 'ref', e.target.value)}
                        placeholder="Card slip / approval code (optional)"
                        style={{
                          width: '100%',
                          padding: '4px 8px',
                          borderRadius: '4px',
                          border: '1px solid #CBD5E1',
                          fontSize: '0.8rem'
                        }}
                      />
                    )}
                  </div>
                );
              })}
            </div>

            {/* Add split row button */}
            <button
              type="button"
              onClick={addSplitRow}
              style={{
                padding: '8px',
                borderRadius: '8px',
                border: '1px dashed #0A3D29',
                background: '#F0FDF4',
                color: '#0A3D29',
                fontWeight: 600,
                fontSize: '0.85rem',
                cursor: 'pointer'
              }}
            >
              + Add Split Payment Method
            </button>
          </div>
        ) : (
          <>
            {/* Payment method */}
            <div className="pay-methods" role="radiogroup" aria-label="Payment method">
              {PAYMENT_MODES.map((mode) => {
                const isSelected = paymentMethod === mode.id;
                const Icon = mode.icon;
                return (
                  <button
                    key={mode.id}
                    type="button"
                    role="radio"
                    aria-checked={isSelected}
                    className={`pay-method ${isSelected ? 'active' : ''}`}
                    onClick={() => {
                      setPaymentMethod(mode.id);
                      setError(null);
                    }}
                  >
                    {isSelected && (
                      <span className="pay-method__check" aria-hidden="true">
                        <Check className="ui-icon" />
                      </span>
                    )}
                    <Icon className="ui-icon pay-method__icon" aria-hidden="true" />
                    <span>{mode.label}</span>
                  </button>
                );
              })}
            </div>

            {/* Cash */}
            {paymentMethod === 'CASH' && (
              <>
                <div className={`pay-cash-input ${isCashInsufficient ? 'is-error' : ''}`}>
                  <span className="pay-cash-input__symbol" aria-hidden="true">₹</span>
                  <input
                    type="number"
                    inputMode="decimal"
                    step="0.01"
                    min="0"
                    aria-label="Cash received from customer"
                    value={cashTendered}
                    onChange={(e) => setCashTendered(e.target.value)}
                    onFocus={(e) => e.target.select()}
                  />
                </div>

                <div className="pay-quick">
                  <button
                    type="button"
                    className={`pay-quick__btn ${isExact ? 'active' : ''}`}
                    onClick={() => applyQuickCash(grandTotal)}
                  >
                    Exact
                  </button>
                  {QUICK_CASH.map((amt) => (
                    <button
                      key={amt}
                      type="button"
                      className={`pay-quick__btn ${!isExact && Math.abs(cashTenderedNum - amt) < 0.005 ? 'active' : ''}`}
                      onClick={() => applyQuickCash(amt)}
                    >
                      ₹{amt}
                    </button>
                  ))}
                </div>

                {isCashInsufficient ? (
                  <div className="pay-note is-error">
                    Cash received is {formatINR(grandTotal - cashTenderedNum)} short of the total.
                  </div>
                ) : cashChangeDue > 0 ? (
                  <div className="pay-note">
                    <span>Change to return</span>
                    <strong>{formatINR(cashChangeDue)}</strong>
                  </div>
                ) : null}
              </>
            )}

            {/* UPI */}
            {paymentMethod === 'UPI' && (
              <div className="pay-ref">
                <p className="pay-ref__hint">
                  Collect {formatINR(grandTotal)} via UPI and confirm the credit on the counter soundbox before printing.
                </p>
                <input
                  type="text"
                  className="form-control"
                  value={upiRef}
                  onChange={(e) => setUpiRef(e.target.value)}
                  placeholder="UPI reference / UTR (optional)"
                  aria-label="UPI transaction reference (optional)"
                />
              </div>
            )}

            {/* Card */}
            {paymentMethod === 'CARD' && (
              <div className="pay-ref">
                <p className="pay-ref__hint">
                  Charge {formatINR(grandTotal)} on the card machine and wait for the approved slip before printing.
                </p>
                <input
                  type="text"
                  className="form-control"
                  value={cardRef}
                  onChange={(e) => setCardRef(e.target.value)}
                  placeholder="Card approval code (optional)"
                  aria-label="Card approval code (optional)"
                />
              </div>
            )}
          </>
        )}

        {/* Dynamic Bill Rewards QR */}
        {groupSettings?.group_checkin_enabled && (
          <div
            style={{
              marginTop: '14px',
              padding: '12px 14px',
              borderRadius: '10px',
              border: '1px solid #cbd5e1',
              background: '#f8fafc'
            }}
          >
            <label
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '8px',
                fontWeight: 600,
                fontSize: '0.9rem',
                color: '#0f172a',
                cursor: 'pointer'
              }}
            >
              <input
                type="checkbox"
                checked={groupQrEnabled}
                onChange={(e) => setGroupQrEnabled(e.target.checked)}
                data-testid="checkout-group-qr-toggle"
              />
              <span>Print Rewards QR on Bill</span>
            </label>
            {groupQrEnabled && (() => {
              const hc = computeGroupHeadcountBreakdown({
                totalGroupSize: groupTotalSize,
                hasPrimaryCustomer: Boolean(custState.selectedCustomer?.id),
                maxParticipants: groupSettings.max_participants_per_invoice || 20
              });
              return (
                <div style={{ marginTop: '10px', display: 'flex', flexDirection: 'column', gap: '8px' }}>
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px' }}>
                    <div>
                      <label style={{ display: 'block', fontSize: '0.78rem', fontWeight: 600, color: '#334155', marginBottom: '4px' }}>
                        Total People in Group ({hc.minTotal}–{hc.maxTotal})
                      </label>
                      <input
                        type="number"
                        min={hc.minTotal}
                        max={hc.maxTotal}
                        value={groupTotalSize}
                        onChange={(e) => {
                          const rawVal = e.target.value;
                          if (rawVal === '') {
                            setGroupTotalSize('');
                            return;
                          }
                          const raw = parseInt(rawVal, 10);
                          setGroupTotalSize(Number.isFinite(raw) ? Math.max(1, Math.min(hc.maxTotal, raw)) : hc.minTotal);
                        }}
                        onBlur={() => {
                          const raw = parseInt(groupTotalSize, 10);
                          setGroupTotalSize(Number.isFinite(raw) ? Math.max(hc.minTotal, Math.min(hc.maxTotal, raw)) : hc.minTotal);
                        }}
                        className="form-control"
                        data-testid="checkout-group-otp-total"
                      />
                    </div>
                    <div>
                      <label style={{ display: 'block', fontSize: '0.78rem', fontWeight: 600, color: '#334155', marginBottom: '4px' }}>
                        Time Limit (Minutes)
                      </label>
                      <input
                        type="number"
                        min={1}
                        max={120}
                        value={groupValidityMinutes}
                        onChange={(e) => setGroupValidityMinutes(Math.max(1, Math.min(120, parseInt(e.target.value, 10) || 1)))}
                        className="form-control"
                        data-testid="checkout-group-otp-minutes"
                      />
                      <div style={{ display: 'flex', gap: '4px', marginTop: '6px', flexWrap: 'wrap' }}>
                        {[1, 2, 3, 4, 5].map((mins) => (
                          <button
                            key={mins}
                            type="button"
                            onClick={() => setGroupValidityMinutes(mins)}
                            style={{
                              padding: '2px 8px',
                              fontSize: '0.75rem',
                              borderRadius: '6px',
                              border: groupValidityMinutes === mins ? '1px solid #0f766e' : '1px solid #cbd5e1',
                              background: groupValidityMinutes === mins ? '#ccfbf1' : '#ffffff',
                              color: '#0f172a',
                              fontWeight: 600,
                              cursor: 'pointer'
                            }}
                          >
                            {mins}m
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>
                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      flexWrap: 'wrap',
                      gap: '8px',
                      padding: '8px 10px',
                      borderRadius: '8px',
                      background: '#ffffff',
                      border: '1px solid #e2e8f0',
                      fontSize: '0.78rem',
                      color: '#334155'
                    }}
                  >
                    <span>
                      <strong>Primary Customer:</strong>{' '}
                      {hc.primaryCustomerCount === 1
                        ? `1 (${custState.selectedCustomer?.full_name || customerName || 'Linked'})`
                        : '0 (Anonymous Bill)'}
                    </span>
                    <span>
                      <strong>Additional Guest Slots:</strong>{' '}
                      <span style={{ color: '#0f766e', fontWeight: 700 }}>{hc.additionalGuestSlots}</span>
                    </span>
                  </div>
                </div>
              );
            })()}
          </div>
        )}
      </div>
    </Modal>
  );
}
