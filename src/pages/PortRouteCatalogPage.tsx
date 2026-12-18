/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useEffect, useMemo, useState } from 'react';
import { MaritimeRoute, PortLocation, UserAccount } from '../types';
import { repository } from '../services/repository';
import { CoastalPageHero } from '../components/CoastalPageHero';
import {
  MapPin,
  Compass,
  Plus,
  Edit3,
  Trash2,
  Search,
  X,
  CheckCircle2,
  AlertTriangle,
  ArrowRight,
  ArrowLeftRight,
  Clock,
  RefreshCw,
  Power,
  ShieldCheck,
  Link2,
} from 'lucide-react';

export const PortRouteCatalogPage: React.FC<{ currentUser: UserAccount }> = ({ currentUser }) => {
  const [ports, setPorts] = useState<PortLocation[]>(() => repository.getPorts());
  const [routes, setRoutes] = useState<MaritimeRoute[]>(() => repository.getRoutes());
  const [portSearchQuery, setPortSearchQuery] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [toast, setToast] = useState<{ type: 'success' | 'error'; message: string } | null>(null);

  // Modal Thêm / Sửa bến cảng (dành riêng cho tài khoản Quản trị - ADMIN)
  const [portModalOpen, setPortModalOpen] = useState(false);
  const [editingPort, setEditingPort] = useState<PortLocation | null>(null);
  const [portFormError, setPortFormError] = useState<string | null>(null);
  const [portFormState, setPortFormState] = useState({
    code: '',
    name: '',
    island: '',
    description: '',
    isOperating: true,
    syncLinkedRoutes: true,
    syncRouteCodes: false,
  });
  const [portToDelete, setPortToDelete] = useState<PortLocation | null>(null);

  // Modal Thêm / Sửa tuyến vận tải (thiết lập dựa vào thông tin bến cảng)
  const [modalOpen, setModalOpen] = useState(false);
  const [editingRoute, setEditingRoute] = useState<MaritimeRoute | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [autoFromPorts, setAutoFromPorts] = useState(true);
  const [createReverseRoute, setCreateReverseRoute] = useState(false);
  const [formState, setFormState] = useState({
    code: '',
    name: '',
    fromPortId: '',
    toPortId: '',
    distanceNauticalMiles: '3.0',
    normalDurationMinutes: '20',
    frequencyText: '30 phút/chuyến',
    isSuspended: false,
    suspensionNotice: '',
  });

  // Modal xác nhận xóa tuyến vận tải
  const [routeToDelete, setRouteToDelete] = useState<MaritimeRoute | null>(null);

  useEffect(() => {
    return repository.subscribe(() => {
      setPorts(repository.getPorts());
      setRoutes(repository.getRoutes());
    });
  }, []);

  const canManagePorts = currentUser.role === 'ADMIN';
  const canManageRoutes = ['ADMIN', 'LEADER', 'DEPT_HEAD', 'OFFICER', 'PORT_STAFF'].includes(
    currentUser.role
  );

  const showToast = (type: 'success' | 'error', message: string) => {
    setToast({ type, message });
    window.setTimeout(() => {
      setToast((curr) => (curr?.message === message ? null : curr));
    }, 5000);
  };

  const getPortById = (portId: string) => ports.find((item) => item.id === portId);

  const getPortName = (portId: string) => {
    const p = getPortById(portId);
    return p ? p.name : portId || '---';
  };

  const getLinkedRoutesForPort = (portId: string) =>
    routes.filter((r) => r.fromPortId === portId || r.toPortId === portId);

  const filteredPorts = useMemo(() => {
    const q = portSearchQuery.trim().toLowerCase();
    if (!q) return ports;
    return ports.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        p.code.toLowerCase().includes(q) ||
        p.id.toLowerCase().includes(q) ||
        p.island.toLowerCase().includes(q) ||
        p.description.toLowerCase().includes(q)
    );
  }, [ports, portSearchQuery]);

  const filteredRoutes = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return routes;
    return routes.filter((r) => {
      const fromP = getPortById(r.fromPortId);
      const toP = getPortById(r.toPortId);
      return (
        r.code.toLowerCase().includes(q) ||
        r.name.toLowerCase().includes(q) ||
        (fromP?.name || '').toLowerCase().includes(q) ||
        (fromP?.code || '').toLowerCase().includes(q) ||
        (fromP?.island || '').toLowerCase().includes(q) ||
        (toP?.name || '').toLowerCase().includes(q) ||
        (toP?.code || '').toLowerCase().includes(q) ||
        (toP?.island || '').toLowerCase().includes(q)
      );
    });
  }, [routes, ports, searchQuery]);

  // =========================================================================
  // QUẢN LÝ BẾN CẢNG (ADMIN)
  // =========================================================================
  const openAddPortModal = () => {
    if (!canManagePorts) return;
    setEditingPort(null);
    setPortFormError(null);
    setPortFormState({
      code: '',
      name: '',
      island: '',
      description: '',
      isOperating: true,
      syncLinkedRoutes: true,
      syncRouteCodes: false,
    });
    setPortModalOpen(true);
  };

  const openEditPortModal = (port: PortLocation) => {
    if (!canManagePorts) return;
    setEditingPort(port);
    setPortFormError(null);
    setPortFormState({
      code: port.code,
      name: port.name,
      island: port.island,
      description: port.description,
      isOperating: port.isOperating !== false,
      syncLinkedRoutes: true,
      syncRouteCodes: false,
    });
    setPortModalOpen(true);
  };

  const handleSavePort = (e: React.FormEvent) => {
    e.preventDefault();
    if (!canManagePorts) return;
    setPortFormError(null);

    const code = portFormState.code.trim().toUpperCase();
    const name = portFormState.name.trim();
    const island = portFormState.island.trim();
    const description = portFormState.description.trim();

    if (!code || !name) {
      setPortFormError('Vui lòng nhập đầy đủ Mã bến và Tên bến cảng.');
      return;
    }

    if (!/^[A-Z0-9_-]{2,24}$/.test(code)) {
      setPortFormError('Mã bến chỉ gồm chữ cái không dấu, số, dấu gạch ngang (-) hoặc gạch dưới (_), dài 2–24 ký tự.');
      return;
    }

    if (!island) {
      setPortFormError('Vui lòng nhập Khu vực / Địa chỉ bến cảng.');
      return;
    }

    const duplicateCode = ports.find(
      (p) => p.code.trim().toUpperCase() === code && p.id !== editingPort?.id
    );
    if (duplicateCode) {
      setPortFormError(`Mã bến "${code}" đã được sử dụng cho "${duplicateCode.name}".`);
      return;
    }

    const duplicateName = ports.find(
      (p) => p.name.trim().toLowerCase() === name.toLowerCase() && p.id !== editingPort?.id
    );
    if (duplicateName) {
      setPortFormError(`Tên bến cảng "${name}" đã tồn tại trong danh mục.`);
      return;
    }

    const portId = editingPort?.id || repository.generateNextPortId();
    const nextPort: PortLocation = {
      id: portId,
      code,
      name,
      island,
      description: description || `Bến thủy nội địa tại ${island}`,
      isOperating: portFormState.isOperating,
    };

    const { port: savedPort, syncedRoutesCount } = repository.savePort(nextPort, {
      syncLinkedRoutes: Boolean(editingPort && portFormState.syncLinkedRoutes),
      syncRouteCodes: Boolean(editingPort && portFormState.syncLinkedRoutes && portFormState.syncRouteCodes),
    });

    repository.addAuditLog({
      userId: currentUser.id,
      userName: currentUser.fullName,
      userRole: currentUser.role,
      action: editingPort ? 'CAP_NHAT_BEN_CANG' : 'THEM_BEN_CANG',
      targetId: savedPort.id,
      targetType: 'SYSTEM',
      details: `${currentUser.fullName} đã ${editingPort ? 'cập nhật' : 'thêm mới'} bến cảng ${savedPort.name} (${savedPort.code} · ${savedPort.id})${
        syncedRoutesCount > 0 ? ` và đồng bộ ${syncedRoutesCount} tuyến vận tải liên kết` : ''
      }.`,
    });

    setPortModalOpen(false);
    showToast(
      'success',
      `Đã ${editingPort ? 'cập nhật' : 'thêm mới'} bến cảng "${savedPort.name}" (${savedPort.code})${
        syncedRoutesCount > 0 ? ` và tự động cập nhật ${syncedRoutesCount} tuyến vận tải liên kết` : ''
      }.`
    );
  };

  const handleTogglePortOperating = (port: PortLocation) => {
    if (!canManagePorts) return;
    const nextOperating = !(port.isOperating !== false);
    repository.savePort({ ...port, isOperating: nextOperating });
    repository.addAuditLog({
      userId: currentUser.id,
      userName: currentUser.fullName,
      userRole: currentUser.role,
      action: 'CAP_NHAT_BEN_CANG',
      targetId: port.id,
      targetType: 'SYSTEM',
      details: `${currentUser.fullName} đã chuyển trạng thái bến cảng ${port.name} (${port.code}) sang "${
        nextOperating ? 'Đang hoạt động' : 'Tạm ngừng hoạt động'
      }".`,
    });
    showToast(
      'success',
      `Bến cảng "${port.name}" đã chuyển sang trạng thái ${
        nextOperating ? 'Đang hoạt động' : 'Tạm ngừng hoạt động'
      }.`
    );
  };

  const handleConfirmDeletePort = () => {
    if (!canManagePorts || !portToDelete) return;
    const deleted = portToDelete;
    const result = repository.deletePort(deleted.id);
    if (!result.ok) {
      setPortToDelete(null);
      showToast('error', result.error || 'Không thể xóa bến cảng này.');
      return;
    }

    repository.addAuditLog({
      userId: currentUser.id,
      userName: currentUser.fullName,
      userRole: currentUser.role,
      action: 'XOA_BEN_CANG',
      targetId: deleted.id,
      targetType: 'SYSTEM',
      details: `${currentUser.fullName} đã xóa bến cảng ${deleted.name} (${deleted.code} · ${deleted.id}).`,
    });

    setPortToDelete(null);
    showToast('success', `Đã xóa bến cảng "${deleted.name}" (${deleted.code}).`);
  };

  // =========================================================================
  // QUẢN LÝ TUYẾN VẬN TẢI HÀNH KHÁCH (THIẾT LẬP DỰA VÀO BẾN CẢNG)
  // =========================================================================
  const deriveRouteFields = (fromPortId: string, toPortId: string) => {
    const fromPort = getPortById(fromPortId);
    const toPort = getPortById(toPortId);
    if (!fromPort || !toPort || fromPort.id === toPort.id) return null;
    return repository.buildRouteIdentityFromPorts(fromPort, toPort);
  };

  const applyPortSelection = (
    nextFromId: string,
    nextToId: string,
    forceAutoDerive?: boolean
  ) => {
    const shouldAuto = forceAutoDerive ?? autoFromPorts;
    const derived = shouldAuto ? deriveRouteFields(nextFromId, nextToId) : null;
    setFormState((prev) => ({
      ...prev,
      fromPortId: nextFromId,
      toPortId: nextToId,
      ...(derived ? { code: derived.code, name: derived.name } : {}),
    }));
  };

  const openAddModal = () => {
    if (ports.length < 2) {
      showToast('error', 'Cần tối thiểu 2 bến cảng trong danh mục để thiết lập tuyến vận tải hành khách.');
      return;
    }
    setEditingRoute(null);
    setFormError(null);
    setAutoFromPorts(true);
    setCreateReverseRoute(false);

    // Ưu tiên chọn cặp bến chưa có tuyến nào; nếu tất cả đã có thì mặc định 2 bến đầu tiên
    let defaultFrom = ports[0]?.id || '';
    let defaultTo = ports[1]?.id || '';
    outer: for (const p1 of ports) {
      for (const p2 of ports) {
        if (p1.id === p2.id) continue;
        if (!routes.some((r) => r.fromPortId === p1.id && r.toPortId === p2.id)) {
          defaultFrom = p1.id;
          defaultTo = p2.id;
          break outer;
        }
      }
    }

    const derived = deriveRouteFields(defaultFrom, defaultTo);
    setFormState({
      code: derived?.code || '',
      name: derived?.name || '',
      fromPortId: defaultFrom,
      toPortId: defaultTo,
      distanceNauticalMiles: '3.0',
      normalDurationMinutes: '20',
      frequencyText: '30 phút/chuyến',
      isSuspended: false,
      suspensionNotice: '',
    });
    setModalOpen(true);
  };

  const openEditModal = (route: MaritimeRoute) => {
    setEditingRoute(route);
    setFormError(null);
    setCreateReverseRoute(false);
    const derived = deriveRouteFields(route.fromPortId, route.toPortId);
    const matchesDerived = Boolean(derived && route.name.trim() === derived.name.trim());
    setAutoFromPorts(matchesDerived);
    setFormState({
      code: route.code,
      name: route.name,
      fromPortId: route.fromPortId,
      toPortId: route.toPortId,
      distanceNauticalMiles: String(route.distanceNauticalMiles),
      normalDurationMinutes: String(route.normalDurationMinutes),
      frequencyText: route.frequencyText || '30 phút/chuyến',
      isSuspended: route.isSuspended,
      suspensionNotice: route.suspensionNotice || '',
    });
    setModalOpen(true);
  };

  const handleSwapRoutePorts = () => {
    if (!formState.fromPortId || !formState.toPortId) return;
    applyPortSelection(formState.toPortId, formState.fromPortId);
  };

  const handleSyncAllRoutesFromPorts = () => {
    if (!canManageRoutes) return;
    const count = repository.syncAllRoutesFromPorts({ syncCodes: false });
    if (count === 0) {
      showToast('success', 'Tất cả tuyến vận tải hiện đã đồng bộ đúng tên theo thông tin bến cảng.');
      return;
    }
    repository.addAuditLog({
      userId: currentUser.id,
      userName: currentUser.fullName,
      userRole: currentUser.role,
      action: 'DONG_BO_TUYEN_THEO_BEN_CANG',
      targetId: 'ROUTES',
      targetType: 'SYSTEM',
      details: `${currentUser.fullName} đã đồng bộ tên cho ${count} tuyến vận tải dựa theo thông tin danh mục bến cảng.`,
    });
    showToast('success', `Đã đồng bộ tên cho ${count} tuyến vận tải theo thông tin bến cảng hiện tại.`);
  };

  const selectedFromPort = getPortById(formState.fromPortId);
  const selectedToPort = getPortById(formState.toPortId);
  const hasReverseRouteAlready = Boolean(
    formState.fromPortId &&
      formState.toPortId &&
      formState.fromPortId !== formState.toPortId &&
      routes.some(
        (r) => r.fromPortId === formState.toPortId && r.toPortId === formState.fromPortId
      )
  );
  const duplicatePairRoute = useMemo(() => {
    if (!formState.fromPortId || !formState.toPortId || formState.fromPortId === formState.toPortId) {
      return undefined;
    }
    return routes.find(
      (r) =>
        r.fromPortId === formState.fromPortId &&
        r.toPortId === formState.toPortId &&
        r.id !== editingRoute?.id
    );
  }, [routes, formState.fromPortId, formState.toPortId, editingRoute?.id]);

  const handleSaveRoute = (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);

    const fromPort = getPortById(formState.fromPortId);
    const toPort = getPortById(formState.toPortId);
    if (!fromPort || !toPort) {
      setFormError('Vui lòng chọn Bến đi và Bến đến hợp lệ từ danh mục bến cảng.');
      return;
    }

    if (fromPort.id === toPort.id) {
      setFormError('Bến đi và Bến đến không được trùng nhau.');
      return;
    }

    const derived = repository.buildRouteIdentityFromPorts(fromPort, toPort);
    const code = (autoFromPorts ? derived.code : formState.code).trim().toUpperCase();
    const name = (autoFromPorts ? derived.name : formState.name).trim();
    const distance = parseFloat(formState.distanceNauticalMiles);
    const duration = parseInt(formState.normalDurationMinutes, 10);

    if (!code || !name) {
      setFormError('Vui lòng nhập đầy đủ Mã tuyến và Tên tuyến vận tải.');
      return;
    }

    if (duplicatePairRoute) {
      setFormError(
        `Đã tồn tại tuyến từ "${fromPort.name}" đến "${toPort.name}" (${duplicatePairRoute.code}). Vui lòng chỉnh sửa tuyến hiện có hoặc chọn cặp bến khác.`
      );
      return;
    }

    if (isNaN(distance) || distance <= 0) {
      setFormError('Cự ly vận tải (hải lý) phải là số lớn hơn 0.');
      return;
    }

    if (isNaN(duration) || duration <= 0) {
      setFormError('Thời gian chạy trung bình (phút) phải là số lớn hơn 0.');
      return;
    }

    const duplicateCode = routes.find(
      (r) => r.code.trim().toUpperCase() === code && r.id !== editingRoute?.id
    );
    if (duplicateCode) {
      setFormError(`Mã tuyến "${code}" đã tồn tại trong danh mục.`);
      return;
    }

    const nowTs = Date.now();
    const nextRoute: MaritimeRoute = {
      id: editingRoute?.id || `ROUTE-${nowTs}`,
      code,
      name,
      fromPortId: fromPort.id,
      toPortId: toPort.id,
      distanceNauticalMiles: Math.round(distance * 100) / 100,
      normalDurationMinutes: duration,
      frequencyText: formState.frequencyText.trim() || '30 phút/chuyến',
      isSuspended: formState.isSuspended,
      suspensionNotice: formState.isSuspended ? formState.suspensionNotice.trim() || undefined : undefined,
    };

    repository.saveRoute(nextRoute);
    repository.addAuditLog({
      userId: currentUser.id,
      userName: currentUser.fullName,
      userRole: currentUser.role,
      action: editingRoute ? 'CAP_NHAT_TUYEN_VAN_TAI' : 'THEM_TUYEN_VAN_TAI',
      targetId: nextRoute.id,
      targetType: 'SYSTEM',
      details: `${currentUser.fullName} đã ${editingRoute ? 'cập nhật' : 'thêm mới'} tuyến vận tải ${nextRoute.code} (${nextRoute.name}) kết nối ${fromPort.name} → ${toPort.name}.`,
    });

    // Tùy chọn tạo luôn tuyến chiều về (khứ hồi) dựa theo thông tin 2 bến cảng
    let createdReverseName = '';
    if (!editingRoute && createReverseRoute && !hasReverseRouteAlready) {
      const reverseDerived = repository.buildRouteIdentityFromPorts(toPort, fromPort);
      const revCodeTaken =
        reverseDerived.code.toUpperCase() === nextRoute.code.toUpperCase() ||
        routes.some((r) => r.code.trim().toUpperCase() === reverseDerived.code.toUpperCase());
      const reverseCode = revCodeTaken ? `${reverseDerived.code}-REV` : reverseDerived.code;
      const reverseRoute: MaritimeRoute = {
        id: `ROUTE-${nowTs + 1}`,
        code: reverseCode,
        name: reverseDerived.name,
        fromPortId: toPort.id,
        toPortId: fromPort.id,
        distanceNauticalMiles: nextRoute.distanceNauticalMiles,
        normalDurationMinutes: nextRoute.normalDurationMinutes,
        frequencyText: nextRoute.frequencyText,
        isSuspended: nextRoute.isSuspended,
        suspensionNotice: nextRoute.suspensionNotice,
      };
      repository.saveRoute(reverseRoute);
      repository.addAuditLog({
        userId: currentUser.id,
        userName: currentUser.fullName,
        userRole: currentUser.role,
        action: 'THEM_TUYEN_VAN_TAI',
        targetId: reverseRoute.id,
        targetType: 'SYSTEM',
        details: `${currentUser.fullName} đã tạo đồng thời tuyến chiều về ${reverseRoute.code} (${reverseRoute.name}) kết nối ${toPort.name} → ${fromPort.name}.`,
      });
      createdReverseName = reverseRoute.name;
    }

    setModalOpen(false);
    showToast(
      'success',
      createdReverseName
        ? `Đã thêm cặp tuyến khứ hồi "${nextRoute.name}" và "${createdReverseName}" theo thông tin bến cảng.`
        : `Đã ${editingRoute ? 'cập nhật' : 'thêm mới'} tuyến vận tải "${nextRoute.name}" (${nextRoute.code}) thành công.`
    );
  };

  const handleConfirmDelete = () => {
    if (!routeToDelete) return;
    if (routes.length <= 1) {
      setRouteToDelete(null);
      showToast('error', 'Hệ thống cần tối thiểu 1 tuyến vận tải hành khách hoạt động.');
      return;
    }

    const deleted = routeToDelete;
    repository.deleteRoute(deleted.id);
    repository.addAuditLog({
      userId: currentUser.id,
      userName: currentUser.fullName,
      userRole: currentUser.role,
      action: 'XOA_TUYEN_VAN_TAI',
      targetId: deleted.id,
      targetType: 'SYSTEM',
      details: `${currentUser.fullName} đã xóa tuyến vận tải ${deleted.code} (${deleted.name}).`,
    });

    setRouteToDelete(null);
    showToast('success', `Đã xóa tuyến vận tải "${deleted.name}" (${deleted.code}).`);
  };

  const editingPortLinkedRoutes = editingPort ? getLinkedRoutesForPort(editingPort.id) : [];
  const deletingPortLinkedRoutes = portToDelete ? getLinkedRoutesForPort(portToDelete.id) : [];

  return (
    <div className="w-full mx-auto space-y-6 transition-all duration-300">
      <CoastalPageHero
        title="Danh mục Bến cảng & Tuyến vận tải hành khách VR-SB"
        subtitle="Quản lý bến thủy nội địa và thiết lập các tuyến vận tải hành khách dựa trên thông tin bến cảng"
        icon={<MapPin className="w-7 h-7" />}
      />

      {toast && (
        <div
          className={`p-3.5 rounded-2xl border text-xs font-bold flex items-center justify-between gap-3 shadow-xs ${
            toast.type === 'success'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
              : 'bg-red-50 border-red-200 text-red-900'
          }`}
        >
          <div className="flex items-center gap-2">
            {toast.type === 'success' ? (
              <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
            ) : (
              <AlertTriangle className="w-4 h-4 text-red-600 shrink-0" />
            )}
            <span>{toast.message}</span>
          </div>
          <button
            type="button"
            onClick={() => setToast(null)}
            className="p-1 rounded-lg hover:bg-black/5 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* DANH SÁCH BẾN CẢNG */}
      <div className="bg-white/95 p-4 sm:p-6 rounded-[24px] border border-[#dce8f7] shadow-[0_12px_32px_-12px_rgba(10,60,130,0.12)] space-y-4 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="font-extrabold uppercase tracking-wider text-[#07244d] text-xs flex items-center gap-2">
              <MapPin className="w-4 h-4 text-[#0c7a45]" />
              Danh mục bến cảng thủy nội địa ({ports.length} bến)
            </h2>
            <p className="text-[11px] text-slate-500 mt-0.5 flex items-center gap-1.5">
              {canManagePorts ? (
                <>
                  <ShieldCheck className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                  <span>
                    Tài khoản Quản trị có quyền thêm mới, chỉnh sửa, tạm ngừng hoặc xóa bến cảng; thông tin tuyến vận tải sẽ cập nhật theo bến cảng.
                  </span>
                </>
              ) : (
                <span>
                  Chỉ tài khoản Quản trị hệ thống mới có quyền thêm hoặc chỉnh sửa danh mục bến cảng.
                </span>
              )}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            {ports.length > 2 && (
              <div className="relative min-w-[190px]">
                <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={portSearchQuery}
                  onChange={(e) => setPortSearchQuery(e.target.value)}
                  placeholder="Tìm mã, tên bến..."
                  className="w-full pl-8 pr-3 py-2 text-xs border border-slate-300 rounded-xl bg-white focus:outline-none focus:ring-2 focus:ring-emerald-500/30"
                />
              </div>
            )}

            {canManagePorts && (
              <button
                type="button"
                onClick={openAddPortModal}
                className="px-4 py-2 bg-[#0c7a45] hover:bg-[#096036] text-white rounded-xl text-xs font-extrabold inline-flex items-center gap-1.5 shadow-xs cursor-pointer transition"
              >
                <Plus className="w-4 h-4" />
                <span>Thêm bến cảng</span>
              </button>
            )}
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          {filteredPorts.length === 0 ? (
            <div className="sm:col-span-2 p-8 text-center bg-slate-50 rounded-2xl border border-dashed border-slate-300 text-slate-500">
              Không tìm thấy bến cảng nào phù hợp với từ khóa tìm kiếm.
            </div>
          ) : (
            filteredPorts.map((p) => {
              const linkedRoutes = getLinkedRoutesForPort(p.id);
              const isOperating = p.isOperating !== false;
              return (
                <div
                  key={p.id}
                  className={`p-4 rounded-2xl border space-y-2.5 flex flex-col justify-between transition ${
                    isOperating
                      ? 'bg-[#f4f8ff] border-[#dce8f7] hover:border-blue-300'
                      : 'bg-amber-50/50 border-amber-200 hover:border-amber-300'
                  }`}
                >
                  <div className="space-y-2">
                    <div className="flex justify-between items-start gap-2">
                      <div className="min-w-0">
                        <h3 className="font-extrabold text-sm text-[#07244d] break-words">
                          {p.name}
                        </h3>
                        <div className="flex flex-wrap items-center gap-1.5 mt-1">
                          <span className="text-[10px] font-mono font-bold bg-[#edf4ff] text-[#0a4ca8] border border-[#cde1fb] px-2 py-0.5 rounded">
                            Mã bến: {p.code}
                          </span>
                          <span className="text-[10px] font-mono font-semibold bg-white text-slate-600 border border-slate-200 px-2 py-0.5 rounded">
                            ID: {p.id}
                          </span>
                          <span className="text-[10px] font-bold bg-white text-[#27518c] border border-[#dce8f7] px-2 py-0.5 rounded inline-flex items-center gap-1">
                            <Link2 className="w-3 h-3" />
                            {linkedRoutes.length} tuyến
                          </span>
                        </div>
                      </div>
                      {isOperating ? (
                        <span className="px-2.5 py-1 rounded-full bg-[#daf5e7] text-[#0c7a45] font-extrabold text-[10px] whitespace-nowrap shrink-0">
                          Đang hoạt động
                        </span>
                      ) : (
                        <span className="px-2.5 py-1 rounded-full bg-amber-100 text-amber-900 border border-amber-300 font-extrabold text-[10px] whitespace-nowrap shrink-0">
                          Tạm ngừng
                        </span>
                      )}
                    </div>

                    <p className="text-[#27518c] text-[11px]">{p.description}</p>
                    <p className="text-[#526c93] text-[10px] italic">
                      Khu vực / Địa chỉ: <strong className="not-italic text-slate-700">{p.island}</strong>
                    </p>
                  </div>

                  {canManagePorts && (
                    <div className="pt-2.5 border-t border-slate-200/80 flex flex-wrap items-center justify-end gap-2">
                      <button
                        type="button"
                        onClick={() => handleTogglePortOperating(p)}
                        className={`px-2.5 py-1.5 rounded-xl bg-white border font-bold text-[11px] inline-flex items-center gap-1 cursor-pointer transition ${
                          isOperating
                            ? 'text-amber-700 border-amber-200 hover:bg-amber-50'
                            : 'text-emerald-700 border-emerald-200 hover:bg-emerald-50'
                        }`}
                      >
                        <Power className="w-3.5 h-3.5" />
                        <span>{isOperating ? 'Tạm ngừng' : 'Mở hoạt động'}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => openEditPortModal(p)}
                        className="px-3 py-1.5 rounded-xl bg-white hover:bg-blue-50 text-blue-700 border border-blue-200 font-bold text-[11px] inline-flex items-center gap-1 cursor-pointer transition"
                      >
                        <Edit3 className="w-3.5 h-3.5" />
                        <span>Chỉnh sửa</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setPortToDelete(p)}
                        className="px-3 py-1.5 rounded-xl bg-white hover:bg-red-50 text-red-700 border border-red-200 font-bold text-[11px] inline-flex items-center gap-1 cursor-pointer transition"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                        <span>Xóa</span>
                      </button>
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      </div>

      {/* DANH SÁCH TUYẾN VẬN TẢI HÀNH KHÁCH */}
      <div className="bg-white/95 p-4 sm:p-6 rounded-[24px] border border-[#dce8f7] shadow-[0_12px_32px_-12px_rgba(10,60,130,0.12)] space-y-4 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="font-extrabold uppercase tracking-wider text-[#07244d] text-xs flex items-center gap-2">
              <Compass className="w-4 h-4 text-[#0d62e8]" />
              Tuyến vận tải hành khách ({routes.length} tuyến)
            </h2>
            <p className="text-[11px] text-slate-500 mt-0.5">
              Các tuyến vận tải được thiết lập trực tiếp từ cặp Bến đi &amp; Bến đến trong danh mục bến cảng
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <div className="relative min-w-[200px]">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Tìm mã, tên tuyến hoặc tên bến..."
                className="w-full pl-8 pr-3 py-2 text-xs border border-slate-300 rounded-xl bg-white focus:outline-none focus:ring-2 focus:ring-blue-500/30"
              />
            </div>

            {canManageRoutes && (
              <>
                <button
                  type="button"
                  onClick={handleSyncAllRoutesFromPorts}
                  title="Cập nhật lại tên các tuyến vận tải theo tên bến cảng hiện tại"
                  className="px-3.5 py-2 bg-white hover:bg-blue-50 text-[#0a4ca8] border border-[#cde1fb] rounded-xl text-xs font-extrabold inline-flex items-center gap-1.5 cursor-pointer transition"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  <span>Đồng bộ tên theo bến</span>
                </button>
                <button
                  type="button"
                  onClick={openAddModal}
                  className="px-4 py-2 bg-[#072b61] hover:bg-[#0c4a9c] text-white rounded-xl text-xs font-extrabold inline-flex items-center gap-1.5 shadow-xs cursor-pointer transition"
                >
                  <Plus className="w-4 h-4" />
                  <span>Thêm tuyến vận tải</span>
                </button>
              </>
            )}
          </div>
        </div>

        <div className="space-y-3">
          {filteredRoutes.length === 0 ? (
            <div className="p-8 text-center bg-slate-50 rounded-2xl border border-dashed border-slate-300 text-slate-500">
              Không tìm thấy tuyến vận tải hành khách nào phù hợp.
            </div>
          ) : (
            filteredRoutes.map((r) => {
              const approxKm = (r.distanceNauticalMiles * 1.852).toFixed(1);
              const fromPort = getPortById(r.fromPortId);
              const toPort = getPortById(r.toPortId);
              const hasInactivePort =
                (fromPort && fromPort.isOperating === false) ||
                (toPort && toPort.isOperating === false);
              return (
                <div
                  key={r.id}
                  className="p-4 bg-[#f4f8ff] rounded-2xl border border-[#dce8f7] flex flex-col md:flex-row md:items-center justify-between gap-3 hover:border-blue-300 transition"
                >
                  <div className="space-y-2 min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono font-bold text-blue-700 bg-white px-2 py-0.5 rounded border border-slate-200">
                        {r.code}
                      </span>
                      <span className="font-extrabold text-sm text-slate-900">{r.name}</span>
                      {r.isSuspended ? (
                        <span className="px-2 py-0.5 rounded-full bg-red-100 text-red-800 border border-red-200 font-bold text-[10px]">
                          Tạm dừng{r.suspensionNotice ? `: ${r.suspensionNotice}` : ''}
                        </span>
                      ) : hasInactivePort ? (
                        <span className="px-2 py-0.5 rounded-full bg-amber-100 text-amber-900 border border-amber-300 font-bold text-[10px]">
                          Bến liên kết đang tạm ngừng
                        </span>
                      ) : (
                        <span className="px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 border border-emerald-200 font-bold text-[10px]">
                          Hoạt động bình thường
                        </span>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-2 text-[11px]">
                      <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-white border border-[#dce8f7] text-[#07244d]">
                        <span className="text-[10px] font-bold uppercase text-slate-400">Đi:</span>
                        <span className="font-mono font-bold text-[#0a4ca8]">
                          {fromPort?.code || r.fromPortId}
                        </span>
                        <span className="font-bold">{fromPort?.name || getPortName(r.fromPortId)}</span>
                        {fromPort?.island && (
                          <span className="text-[10px] text-slate-500">({fromPort.island})</span>
                        )}
                        {fromPort && fromPort.isOperating === false && (
                          <span className="text-[10px] font-bold text-amber-700">[Tạm ngừng]</span>
                        )}
                      </div>

                      <ArrowRight className="w-4 h-4 text-blue-500 shrink-0" />

                      <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-white border border-[#dce8f7] text-[#07244d]">
                        <span className="text-[10px] font-bold uppercase text-slate-400">Đến:</span>
                        <span className="font-mono font-bold text-[#0c7a45]">
                          {toPort?.code || r.toPortId}
                        </span>
                        <span className="font-bold">{toPort?.name || getPortName(r.toPortId)}</span>
                        {toPort?.island && (
                          <span className="text-[10px] text-slate-500">({toPort.island})</span>
                        )}
                        {toPort && toPort.isOperating === false && (
                          <span className="text-[10px] font-bold text-amber-700">[Tạm ngừng]</span>
                        )}
                      </div>
                    </div>

                    <p className="text-slate-600 text-[11px] flex flex-wrap items-center gap-x-3 gap-y-1">
                      <span>
                        Cự ly vận tải: <strong>{r.distanceNauticalMiles} hải lý (~{approxKm} km)</strong>
                      </span>
                      <span className="inline-flex items-center gap-1">
                        <Clock className="w-3 h-3 text-slate-400" />
                        Thời gian chạy trung bình: <strong>{r.normalDurationMinutes} phút</strong>
                      </span>
                      <span>
                        Tần suất: <strong>{r.frequencyText || '30 phút/chuyến'}</strong>
                      </span>
                    </p>
                  </div>

                  {canManageRoutes && (
                    <div className="flex items-center gap-2 shrink-0 self-end md:self-center">
                      <button
                        type="button"
                        onClick={() => openEditModal(r)}
                        className="px-3 py-1.5 rounded-xl bg-white hover:bg-blue-50 text-blue-700 border border-blue-200 font-bold text-[11px] inline-flex items-center gap-1 cursor-pointer transition"
                      >
                        <Edit3 className="w-3.5 h-3.5" />
                        <span>Sửa</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setRouteToDelete(r)}
                        className="px-3 py-1.5 rounded-xl bg-white hover:bg-red-50 text-red-700 border border-red-200 font-bold text-[11px] inline-flex items-center gap-1 cursor-pointer transition"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                        <span>Xóa</span>
                      </button>
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      </div>

      {/* MODAL THÊM / SỬA BẾN CẢNG (ADMIN) */}
      {portModalOpen && canManagePorts && (
        <div
          onClick={() => setPortModalOpen(false)}
          className="fixed inset-0 z-50 bg-slate-950/70 backdrop-blur-xs flex items-center justify-center p-4"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="bg-white rounded-2xl max-w-lg w-full max-h-[90vh] flex flex-col border border-slate-200 shadow-2xl overflow-hidden animate-in zoom-in-95"
          >
            <div className="px-5 py-4 bg-gradient-to-r from-[#095c34] to-[#0e8a4e] text-white flex items-center justify-between shrink-0">
              <div>
                <h3 className="text-sm font-extrabold">
                  {editingPort
                    ? `Chỉnh sửa bến cảng: ${editingPort.name}`
                    : 'Thêm bến cảng thủy nội địa mới'}
                </h3>
                <p className="text-[11px] text-emerald-100">
                  Thông tin bến cảng được dùng làm cơ sở thiết lập tuyến vận tải, phân quyền bến và ca trực
                </p>
              </div>
              <button
                type="button"
                onClick={() => setPortModalOpen(false)}
                className="p-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-white cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleSavePort} className="p-5 overflow-y-auto space-y-4 text-xs">
              {portFormError && (
                <div className="p-3 bg-red-50 border border-red-200 rounded-xl text-red-800 font-semibold flex items-center gap-2">
                  <AlertTriangle className="w-4 h-4 text-red-600 shrink-0" />
                  <span>{portFormError}</span>
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="block font-bold text-slate-700 mb-1">Mã bến (*)</label>
                  <input
                    type="text"
                    required
                    value={portFormState.code}
                    onChange={(e) => setPortFormState({ ...portFormState, code: e.target.value })}
                    placeholder="VD: LS-DL, SA-KY"
                    className="w-full p-2.5 border border-slate-300 rounded-xl font-mono font-bold uppercase"
                  />
                </div>

                <div className="sm:col-span-2">
                  <label className="block font-bold text-slate-700 mb-1">Tên bến cảng (*)</label>
                  <input
                    type="text"
                    required
                    value={portFormState.name}
                    onChange={(e) => setPortFormState({ ...portFormState, name: e.target.value })}
                    placeholder="VD: Bến cảng Lý Sơn (Đảo Lớn)"
                    className="w-full p-2.5 border border-slate-300 rounded-xl font-semibold"
                  />
                </div>
              </div>

              <div>
                <label className="block font-bold text-slate-700 mb-1">Khu vực / Địa chỉ (*)</label>
                <input
                  type="text"
                  required
                  value={portFormState.island}
                  onChange={(e) => setPortFormState({ ...portFormState, island: e.target.value })}
                  placeholder="VD: Đảo Lớn, Đảo Bé, Xã Bình Châu..."
                  className="w-full p-2.5 border border-slate-300 rounded-xl font-semibold"
                />
              </div>

              <div>
                <label className="block font-bold text-slate-700 mb-1">Mô tả chi tiết bến cảng</label>
                <textarea
                  rows={2}
                  value={portFormState.description}
                  onChange={(e) =>
                    setPortFormState({ ...portFormState, description: e.target.value })
                  }
                  placeholder="Mô tả vị trí, quy mô tiếp nhận phương tiện VR-SB..."
                  className="w-full p-2.5 border border-slate-300 rounded-xl resize-none"
                />
              </div>

              <div className="p-3 bg-slate-50 rounded-xl border border-slate-200 space-y-2">
                <label className="flex items-center gap-2 cursor-pointer font-bold text-slate-800">
                  <input
                    type="checkbox"
                    checked={portFormState.isOperating}
                    onChange={(e) =>
                      setPortFormState({ ...portFormState, isOperating: e.target.checked })
                    }
                    className="rounded w-4 h-4 text-emerald-600"
                  />
                  <span>Bến cảng đang hoạt động tiếp nhận phương tiện VR-SB</span>
                </label>
                {!portFormState.isOperating && (
                  <p className="text-[11px] text-amber-800">
                    Khi tạm ngừng hoạt động, các tuyến vận tải kết nối bến này sẽ hiển thị cảnh báo tạm ngừng bến.
                  </p>
                )}
              </div>

              {editingPort && editingPortLinkedRoutes.length > 0 && (
                <div className="p-3 bg-blue-50/70 rounded-xl border border-blue-200 space-y-2">
                  <p className="text-[11px] font-bold text-blue-950">
                    Bến cảng này đang gắn với {editingPortLinkedRoutes.length} tuyến vận tải hành khách:
                  </p>
                  <ul className="text-[11px] text-blue-900 space-y-0.5 pl-4 list-disc">
                    {editingPortLinkedRoutes.map((r) => (
                      <li key={r.id}>
                        <span className="font-mono font-bold">{r.code}</span> — {r.name}
                      </li>
                    ))}
                  </ul>
                  <label className="flex items-center gap-2 cursor-pointer font-bold text-blue-950 pt-1">
                    <input
                      type="checkbox"
                      checked={portFormState.syncLinkedRoutes}
                      onChange={(e) =>
                        setPortFormState({
                          ...portFormState,
                          syncLinkedRoutes: e.target.checked,
                        })
                      }
                      className="rounded w-4 h-4 text-blue-600"
                    />
                    <span>Tự động cập nhật tên các tuyến vận tải liên kết theo tên bến mới</span>
                  </label>
                  {portFormState.syncLinkedRoutes &&
                    portFormState.code.trim().toUpperCase() !== editingPort.code.trim().toUpperCase() && (
                      <label className="flex items-center gap-2 cursor-pointer font-semibold text-blue-900 pl-6">
                        <input
                          type="checkbox"
                          checked={portFormState.syncRouteCodes}
                          onChange={(e) =>
                            setPortFormState({
                              ...portFormState,
                              syncRouteCodes: e.target.checked,
                            })
                          }
                          className="rounded w-4 h-4 text-blue-600"
                        />
                        <span>Cập nhật luôn mã tuyến theo mã bến mới</span>
                      </label>
                    )}
                </div>
              )}

              <div className="flex justify-end gap-2 pt-2 border-t border-slate-100">
                <button
                  type="button"
                  onClick={() => setPortModalOpen(false)}
                  className="px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-xl font-bold cursor-pointer"
                >
                  Hủy bỏ
                </button>
                <button
                  type="submit"
                  className="px-5 py-2 bg-[#0c7a45] hover:bg-[#096036] text-white rounded-xl font-extrabold cursor-pointer shadow-xs"
                >
                  {editingPort ? 'Lưu thông tin bến' : 'Thêm bến cảng'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL XÁC NHẬN XÓA BẾN CẢNG (ADMIN) */}
      {portToDelete && canManagePorts && (
        <div
          onClick={() => setPortToDelete(null)}
          className="fixed inset-0 z-50 bg-slate-950/70 backdrop-blur-xs flex items-center justify-center p-4"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="bg-white rounded-2xl max-w-md w-full p-5 border border-slate-200 shadow-2xl space-y-4 text-xs animate-in zoom-in-95"
          >
            <div className="flex items-start gap-3">
              <div className="w-10 h-10 rounded-xl bg-red-100 text-red-600 flex items-center justify-center shrink-0">
                <Trash2 className="w-5 h-5" />
              </div>
              <div className="space-y-1.5">
                <h3 className="text-sm font-extrabold text-slate-900">Xác nhận xóa bến cảng</h3>
                {deletingPortLinkedRoutes.length > 0 ? (
                  <>
                    <p className="text-red-700 font-semibold">
                      Không thể xóa bến cảng{' '}
                      <strong>
                        {portToDelete.name} ({portToDelete.code})
                      </strong>{' '}
                      vì đang được sử dụng bởi {deletingPortLinkedRoutes.length} tuyến vận tải:
                    </p>
                    <ul className="text-slate-700 pl-4 list-disc space-y-0.5">
                      {deletingPortLinkedRoutes.map((r) => (
                        <li key={r.id}>
                          <span className="font-mono font-bold">{r.code}</span> — {r.name}
                        </li>
                      ))}
                    </ul>
                    <p className="text-slate-500">
                      Vui lòng chỉnh sửa hoặc xóa các tuyến liên kết trên trước khi xóa bến cảng này.
                    </p>
                  </>
                ) : ports.length <= 2 ? (
                  <p className="text-amber-800 font-semibold">
                    Hệ thống cần duy trì tối thiểu 2 bến cảng để thiết lập tuyến vận tải hành khách. Bạn có thể chỉnh sửa thông tin bến thay vì xóa.
                  </p>
                ) : (
                  <p className="text-slate-600">
                    Bạn có chắc chắn muốn xóa bến cảng{' '}
                    <strong className="text-slate-900">
                      {portToDelete.name} ({portToDelete.code})
                    </strong>
                    ? Các hồ sơ chuyến đã phát hành trước đây vẫn giữ nguyên tên bến đã lưu.
                  </p>
                )}
              </div>
            </div>

            <div className="flex justify-end gap-2 pt-2 border-t border-slate-100">
              <button
                type="button"
                onClick={() => setPortToDelete(null)}
                className="px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-xl font-bold cursor-pointer"
              >
                Đóng
              </button>
              {deletingPortLinkedRoutes.length === 0 && ports.length > 2 && (
                <button
                  type="button"
                  onClick={handleConfirmDeletePort}
                  className="px-4 py-2 bg-red-600 hover:bg-red-700 text-white rounded-xl font-extrabold cursor-pointer"
                >
                  Xác nhận xóa
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* MODAL THÊM / SỬA TUYẾN VẬN TẢI (DỰA VÀO THÔNG TIN BẾN CẢNG) */}
      {modalOpen && (
        <div
          onClick={() => setModalOpen(false)}
          className="fixed inset-0 z-50 bg-slate-950/70 backdrop-blur-xs flex items-center justify-center p-4"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="bg-white rounded-2xl max-w-xl w-full max-h-[90vh] flex flex-col border border-slate-200 shadow-2xl overflow-hidden animate-in zoom-in-95"
          >
            <div className="px-5 py-4 bg-gradient-to-r from-[#072b61] to-[#1264c9] text-white flex items-center justify-between shrink-0">
              <div>
                <h3 className="text-sm font-extrabold">
                  {editingRoute
                    ? `Chỉnh sửa tuyến vận tải: ${editingRoute.name}`
                    : 'Thiết lập tuyến vận tải hành khách mới'}
                </h3>
                <p className="text-[11px] text-blue-100">
                  Chọn Bến đi &amp; Bến đến từ danh mục bến cảng — tên tuyến &amp; mã tuyến tự động thiết lập theo thông tin bến
                </p>
              </div>
              <button
                type="button"
                onClick={() => setModalOpen(false)}
                className="p-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-white cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleSaveRoute} className="p-5 overflow-y-auto space-y-4 text-xs">
              {formError && (
                <div className="p-3 bg-red-50 border border-red-200 rounded-xl text-red-800 font-semibold flex items-center gap-2">
                  <AlertTriangle className="w-4 h-4 text-red-600 shrink-0" />
                  <span>{formError}</span>
                </div>
              )}

              {/* BƯỚC 1: CHỌN BẾN ĐI & BẾN ĐẾN TỪ DANH MỤC BẾN CẢNG */}
              <div className="p-3.5 bg-[#f4f8ff] rounded-2xl border border-[#cde1fb] space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-extrabold text-[#07244d] uppercase tracking-wider text-[11px]">
                    1. Thông tin Bến đi &amp; Bến đến
                  </span>
                  <button
                    type="button"
                    onClick={handleSwapRoutePorts}
                    className="px-2.5 py-1 rounded-lg bg-white hover:bg-blue-50 text-[#0a4ca8] border border-[#cde1fb] font-bold text-[11px] inline-flex items-center gap-1 cursor-pointer transition"
                  >
                    <ArrowLeftRight className="w-3.5 h-3.5" />
                    <span>Đảo chiều bến</span>
                  </button>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block font-bold text-slate-700 mb-1">Bến đi (*)</label>
                    <select
                      value={formState.fromPortId}
                      onChange={(e) => applyPortSelection(e.target.value, formState.toPortId)}
                      className="w-full p-2.5 border border-slate-300 rounded-xl bg-white font-semibold"
                    >
                      {ports.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name} ({p.code}){p.isOperating === false ? ' [Tạm ngừng]' : ''}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label className="block font-bold text-slate-700 mb-1">Bến đến (*)</label>
                    <select
                      value={formState.toPortId}
                      onChange={(e) => applyPortSelection(formState.fromPortId, e.target.value)}
                      className="w-full p-2.5 border border-slate-300 rounded-xl bg-white font-semibold"
                    >
                      {ports.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name} ({p.code}){p.isOperating === false ? ' [Tạm ngừng]' : ''}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                {selectedFromPort && selectedToPort && selectedFromPort.id !== selectedToPort.id && (
                  <div className="p-2.5 bg-white rounded-xl border border-[#dce8f7] flex flex-wrap items-center gap-2 text-[11px]">
                    <span className="font-mono font-bold text-[#0a4ca8] bg-[#edf4ff] px-1.5 py-0.5 rounded">
                      {selectedFromPort.code}
                    </span>
                    <span className="font-bold text-slate-900">{selectedFromPort.name}</span>
                    <span className="text-slate-400">({selectedFromPort.island})</span>
                    <ArrowRight className="w-3.5 h-3.5 text-blue-600 shrink-0" />
                    <span className="font-mono font-bold text-[#0c7a45] bg-[#daf5e7] px-1.5 py-0.5 rounded">
                      {selectedToPort.code}
                    </span>
                    <span className="font-bold text-slate-900">{selectedToPort.name}</span>
                    <span className="text-slate-400">({selectedToPort.island})</span>
                  </div>
                )}

                {formState.fromPortId === formState.toPortId && (
                  <p className="text-[11px] font-bold text-red-700">
                    Bến đi và Bến đến đang trùng nhau — vui lòng chọn 2 bến khác nhau.
                  </p>
                )}

                {duplicatePairRoute && (
                  <p className="text-[11px] font-bold text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-1.5">
                    Cặp bến này đã có tuyến &quot;{duplicatePairRoute.name}&quot; ({duplicatePairRoute.code}).
                  </p>
                )}

                {((selectedFromPort && selectedFromPort.isOperating === false) ||
                  (selectedToPort && selectedToPort.isOperating === false)) && (
                  <p className="text-[11px] font-semibold text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-1.5">
                    Lưu ý: Một trong hai bến đã chọn hiện đang ở trạng thái Tạm ngừng hoạt động.
                  </p>
                )}
              </div>

              {/* BƯỚC 2: TÊN & MÃ TUYẾN THIẾT LẬP THEO BẾN CẢNG */}
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label className="flex items-center gap-2 cursor-pointer font-bold text-[#07244d]">
                    <input
                      type="checkbox"
                      checked={autoFromPorts}
                      onChange={(e) => {
                        const checked = e.target.checked;
                        setAutoFromPorts(checked);
                        if (checked) {
                          applyPortSelection(formState.fromPortId, formState.toPortId, true);
                        }
                      }}
                      className="rounded w-4 h-4 text-blue-600"
                    />
                    <span>Tự động thiết lập Mã &amp; Tên tuyến theo thông tin bến cảng</span>
                  </label>

                  {!autoFromPorts && selectedFromPort && selectedToPort && selectedFromPort.id !== selectedToPort.id && (
                    <button
                      type="button"
                      onClick={() => applyPortSelection(formState.fromPortId, formState.toPortId, true)}
                      className="text-[11px] font-bold text-blue-700 hover:underline cursor-pointer"
                    >
                      Đặt lại theo bến cảng
                    </button>
                  )}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div>
                    <label className="block font-bold text-slate-700 mb-1">Mã tuyến (*)</label>
                    <input
                      type="text"
                      required
                      value={formState.code}
                      readOnly={autoFromPorts}
                      onChange={(e) => setFormState({ ...formState, code: e.target.value })}
                      placeholder="VD: LS-DL-LS-DB"
                      className={`w-full p-2.5 border border-slate-300 rounded-xl font-mono font-bold uppercase ${
                        autoFromPorts ? 'bg-slate-100 text-slate-700' : 'bg-white'
                      }`}
                    />
                  </div>

                  <div className="sm:col-span-2">
                    <label className="block font-bold text-slate-700 mb-1">Tên tuyến vận tải (*)</label>
                    <input
                      type="text"
                      required
                      value={formState.name}
                      readOnly={autoFromPorts}
                      onChange={(e) => setFormState({ ...formState, name: e.target.value })}
                      placeholder="VD: Tuyến Bến cảng Lý Sơn → Bến Đảo Bé"
                      className={`w-full p-2.5 border border-slate-300 rounded-xl font-semibold ${
                        autoFromPorts ? 'bg-slate-100 text-slate-700' : 'bg-white'
                      }`}
                    />
                  </div>
                </div>
              </div>

              {/* BƯỚC 3: THÔNG SỐ HÀNH TRÌNH */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="block font-bold text-slate-700 mb-1">Cự ly (hải lý) (*)</label>
                  <input
                    type="number"
                    step="0.1"
                    min="0.1"
                    required
                    value={formState.distanceNauticalMiles}
                    onChange={(e) =>
                      setFormState({ ...formState, distanceNauticalMiles: e.target.value })
                    }
                    className="w-full p-2.5 border border-slate-300 rounded-xl font-bold"
                  />
                </div>

                <div>
                  <label className="block font-bold text-slate-700 mb-1">Thời gian chạy (phút) (*)</label>
                  <input
                    type="number"
                    min="1"
                    required
                    value={formState.normalDurationMinutes}
                    onChange={(e) =>
                      setFormState({ ...formState, normalDurationMinutes: e.target.value })
                    }
                    className="w-full p-2.5 border border-slate-300 rounded-xl font-bold"
                  />
                </div>

                <div>
                  <label className="block font-bold text-slate-700 mb-1">Tần suất khai thác</label>
                  <input
                    type="text"
                    value={formState.frequencyText}
                    onChange={(e) => setFormState({ ...formState, frequencyText: e.target.value })}
                    placeholder="30 phút/chuyến"
                    className="w-full p-2.5 border border-slate-300 rounded-xl"
                  />
                </div>
              </div>

              {!editingRoute &&
                selectedFromPort &&
                selectedToPort &&
                selectedFromPort.id !== selectedToPort.id &&
                !hasReverseRouteAlready && (
                  <div className="p-3 bg-emerald-50/70 rounded-xl border border-emerald-200">
                    <label className="flex items-center gap-2 cursor-pointer font-bold text-emerald-950">
                      <input
                        type="checkbox"
                        checked={createReverseRoute}
                        onChange={(e) => setCreateReverseRoute(e.target.checked)}
                        className="rounded w-4 h-4 text-emerald-600"
                      />
                      <span>
                        Tạo đồng thời tuyến chiều về ({selectedToPort.name} → {selectedFromPort.name})
                      </span>
                    </label>
                  </div>
                )}

              <div className="p-3 bg-slate-50 rounded-xl border border-slate-200 space-y-2">
                <label className="flex items-center gap-2 cursor-pointer font-bold text-slate-800">
                  <input
                    type="checkbox"
                    checked={formState.isSuspended}
                    onChange={(e) =>
                      setFormState({ ...formState, isSuspended: e.target.checked })
                    }
                    className="rounded w-4 h-4 text-red-600"
                  />
                  <span>Tạm dừng khai thác tuyến (thời tiết / bảo trì)</span>
                </label>

                {formState.isSuspended && (
                  <input
                    type="text"
                    value={formState.suspensionNotice}
                    onChange={(e) =>
                      setFormState({ ...formState, suspensionNotice: e.target.value })
                    }
                    placeholder="Nhập lý do tạm dừng..."
                    className="w-full p-2 border border-red-200 rounded-lg bg-white text-xs"
                  />
                )}
              </div>

              <div className="flex justify-end gap-2 pt-2 border-t border-slate-100">
                <button
                  type="button"
                  onClick={() => setModalOpen(false)}
                  className="px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-xl font-bold cursor-pointer"
                >
                  Hủy bỏ
                </button>
                <button
                  type="submit"
                  className="px-5 py-2 bg-[#072b61] hover:bg-[#0c4a9c] text-white rounded-xl font-extrabold cursor-pointer shadow-xs"
                >
                  {editingRoute ? 'Lưu thay đổi' : 'Thêm tuyến vận tải'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL XÁC NHẬN XÓA TUYẾN VẬN TẢI */}
      {routeToDelete && (
        <div
          onClick={() => setRouteToDelete(null)}
          className="fixed inset-0 z-50 bg-slate-950/70 backdrop-blur-xs flex items-center justify-center p-4"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="bg-white rounded-2xl max-w-md w-full p-5 border border-slate-200 shadow-2xl space-y-4 text-xs animate-in zoom-in-95"
          >
            <div className="flex items-start gap-3">
              <div className="w-10 h-10 rounded-xl bg-red-100 text-red-600 flex items-center justify-center shrink-0">
                <Trash2 className="w-5 h-5" />
              </div>
              <div>
                <h3 className="text-sm font-extrabold text-slate-900">Xác nhận xóa tuyến vận tải</h3>
                <p className="text-slate-600 mt-1">
                  Bạn có chắc chắn muốn xóa tuyến{' '}
                  <strong className="text-slate-900">
                    {routeToDelete.name} ({routeToDelete.code})
                  </strong>
                  ? Các hồ sơ chuyến cũ vẫn giữ nguyên tên tuyến đã lưu.
                </p>
              </div>
            </div>

            <div className="flex justify-end gap-2 pt-2 border-t border-slate-100">
              <button
                type="button"
                onClick={() => setRouteToDelete(null)}
                className="px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-xl font-bold cursor-pointer"
              >
                Hủy bỏ
              </button>
              <button
                type="button"
                onClick={handleConfirmDelete}
                className="px-4 py-2 bg-red-600 hover:bg-red-700 text-white rounded-xl font-extrabold cursor-pointer"
              >
                Xác nhận xóa
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
