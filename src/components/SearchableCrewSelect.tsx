/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, Search, X } from 'lucide-react';
import { normalizeVietnameseText } from '../utils/certificateNameMatch';

export interface SearchableSelectOption {
  value: string;
  label: string;
  sublabel?: string;
  badgeText?: string;
  badgeTone?: 'danger' | 'neutral';
  searchText?: string;
}

interface SearchableCrewSelectProps {
  value: string;
  options: SearchableSelectOption[];
  placeholder: string;
  searchPlaceholder: string;
  emptyText?: string;
  onChange: (value: string) => void;
  triggerClassName?: string;
  title?: string;
}

export const SearchableCrewSelect: React.FC<SearchableCrewSelectProps> = ({
  value,
  options,
  placeholder,
  searchPlaceholder,
  emptyText = 'Không tìm thấy kết quả phù hợp',
  onChange,
  triggerClassName = '',
  title,
}) => {
  const [isOpen, setIsOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [highlightedIdx, setHighlightedIdx] = useState(0);
  const [panelStyle, setPanelStyle] = useState<React.CSSProperties>({});

  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const selectedOption = useMemo(
    () => options.find((opt) => opt.value === value) || null,
    [options, value]
  );

  const filteredOptions = useMemo(() => {
    const normQuery = normalizeVietnameseText(query);
    if (!normQuery) return options;
    return options.filter((opt) =>
      normalizeVietnameseText(opt.searchText || opt.label).includes(normQuery)
    );
  }, [options, query]);

  const updatePanelPosition = () => {
    const triggerEl = triggerRef.current;
    if (!triggerEl) return;
    const rect = triggerEl.getBoundingClientRect();
    const viewportHeight = window.innerHeight;
    const viewportWidth = window.innerWidth;
    const desiredWidth = Math.max(rect.width, 260);
    const maxWidth = Math.min(desiredWidth, viewportWidth - 16);
    const left = Math.max(8, Math.min(rect.left, viewportWidth - maxWidth - 8));

    const spaceBelow = viewportHeight - rect.bottom - 12;
    const spaceAbove = rect.top - 12;
    const estimatedHeight = 270;
    const openUpward = spaceBelow < 210 && spaceAbove > spaceBelow;

    if (openUpward) {
      setPanelStyle({
        position: 'fixed',
        left,
        width: maxWidth,
        bottom: viewportHeight - rect.top + 4,
        maxHeight: Math.min(estimatedHeight, Math.max(140, spaceAbove)),
        zIndex: 9999,
      });
    } else {
      setPanelStyle({
        position: 'fixed',
        left,
        width: maxWidth,
        top: rect.bottom + 4,
        maxHeight: Math.min(estimatedHeight, Math.max(140, spaceBelow)),
        zIndex: 9999,
      });
    }
  };

  useLayoutEffect(() => {
    if (!isOpen) return;
    updatePanelPosition();
    const raf = window.requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(raf);
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;

    const handleOutsideMouseDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (
        triggerRef.current?.contains(target) ||
        panelRef.current?.contains(target)
      ) {
        return;
      }
      setIsOpen(false);
    };

    const handleScrollOrResize = () => {
      updatePanelPosition();
    };

    document.addEventListener('mousedown', handleOutsideMouseDown);
    window.addEventListener('resize', handleScrollOrResize);
    window.addEventListener('scroll', handleScrollOrResize, true);
    return () => {
      document.removeEventListener('mousedown', handleOutsideMouseDown);
      window.removeEventListener('resize', handleScrollOrResize);
      window.removeEventListener('scroll', handleScrollOrResize, true);
    };
  }, [isOpen]);

  useEffect(() => {
    setHighlightedIdx(0);
  }, [query, isOpen]);

  const handleSelect = (optValue: string) => {
    onChange(optValue);
    setQuery('');
    setIsOpen(false);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      setIsOpen(false);
      triggerRef.current?.focus();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      setHighlightedIdx((prev) =>
        filteredOptions.length === 0 ? 0 : Math.min(prev + 1, filteredOptions.length - 1)
      );
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setHighlightedIdx((prev) => Math.max(prev - 1, 0));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const target = filteredOptions[highlightedIdx];
      if (target) handleSelect(target.value);
    }
  };

  return (
    <div className="relative w-full">
      <button
        ref={triggerRef}
        type="button"
        data-form-control="select"
        title={title}
        aria-haspopup="listbox"
        aria-expanded={isOpen}
        onClick={() => {
          setIsOpen((prev) => {
            if (prev) setQuery('');
            return !prev;
          });
        }}
        className={`w-full flex items-center justify-between gap-2 text-left cursor-pointer transition text-[13px] ${triggerClassName}`}
      >
        <span className={`truncate ${selectedOption ? '' : 'text-slate-500'}`}>
          {selectedOption ? selectedOption.label : placeholder}
        </span>
        <ChevronDown
          className={`w-3.5 h-3.5 shrink-0 text-slate-400 transition-transform ${
            isOpen ? 'rotate-180 text-blue-600' : ''
          }`}
        />
      </button>

      {isOpen &&
        createPortal(
          <div
            ref={panelRef}
            style={panelStyle}
            className="bg-white rounded-xl border border-slate-300 shadow-xl flex flex-col overflow-hidden"
          >
            {/* Ô tìm kiếm theo tên nằm bên trong Select */}
            <div className="p-2 border-b border-slate-200 bg-slate-50 shrink-0">
              <div className="relative">
                <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  ref={inputRef}
                  type="text"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  onKeyDown={handleKeyDown}
                  placeholder={searchPlaceholder}
                  className="w-full pl-8 pr-7 py-1.5 text-[13px] border border-slate-300 rounded-lg bg-white text-slate-800 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none"
                />
                {query && (
                  <button
                    type="button"
                    onClick={() => {
                      setQuery('');
                      inputRef.current?.focus();
                    }}
                    aria-label="Xóa từ khóa tìm kiếm"
                    className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 cursor-pointer"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
            </div>

            {/* Danh sách lựa chọn đã lọc theo chức danh và tên */}
            <div role="listbox" className="overflow-y-auto divide-y divide-slate-100 flex-1">
              {filteredOptions.length === 0 ? (
                <div
                  data-form-select-sublabel=""
                  className="px-3 py-3 text-xs text-slate-500 italic text-center"
                >
                  {emptyText}
                </div>
              ) : (
                filteredOptions.map((opt, i) => {
                  const isSelected = opt.value === value;
                  const isHighlighted = i === highlightedIdx;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      role="option"
                      aria-selected={isSelected}
                      data-form-select-option=""
                      onMouseEnter={() => setHighlightedIdx(i)}
                      onClick={() => handleSelect(opt.value)}
                      className={`w-full text-left px-3 py-2 text-[13px] transition flex items-start justify-between gap-2 cursor-pointer ${
                        isSelected
                          ? 'bg-blue-50 text-blue-950 font-bold'
                          : isHighlighted
                          ? 'bg-slate-100 text-slate-900'
                          : 'bg-white text-slate-800 hover:bg-slate-50'
                      }`}
                    >
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className="truncate font-semibold">{opt.label}</span>
                          {opt.badgeText && (
                            <span
                              data-form-select-sublabel=""
                              className={`text-xs font-extrabold px-1.5 py-0.5 rounded ${
                                opt.badgeTone === 'danger'
                                  ? 'bg-red-100 text-red-700'
                                  : 'bg-slate-100 text-slate-600'
                              }`}
                            >
                              {opt.badgeText}
                            </span>
                          )}
                        </div>
                        {opt.sublabel && (
                          <p
                            data-form-select-sublabel=""
                            className="text-xs text-slate-500 truncate font-normal"
                          >
                            {opt.sublabel}
                          </p>
                        )}
                      </div>
                      {isSelected && (
                        <Check className="w-3.5 h-3.5 text-blue-600 shrink-0 mt-0.5" />
                      )}
                    </button>
                  );
                })
              )}
            </div>
          </div>,
          document.body
        )}
    </div>
  );
};
