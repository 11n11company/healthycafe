import React from 'react';
import { Search, X } from 'lucide-react';

export function PageLayout({ children, className = '' }) {
  return <div className={`ui-page-layout ${className}`.trim()}>{children}</div>;
}

export function PageTitle({ title, subtitle, className = '' }) {
  return (
    <div className={`ui-page-heading-group ${className}`.trim()}>
      <h2 className="ui-section-heading">{title}</h2>
      {subtitle && <p className="ui-section-subtitle">{subtitle}</p>}
    </div>
  );
}

export function PageHeader({ title, subtitle, actions, children, className = '' }) {
  return (
    <div className={`ui-page-header ${className}`.trim()}>
      {(title || subtitle) && <PageTitle title={title} subtitle={subtitle} />}
      {children}
      {actions && <div className="ui-page-header__actions">{actions}</div>}
    </div>
  );
}

export function PageToolbar({ children, className = '' }) {
  return <div className={`ui-page-toolbar admin-toolbar ${className}`.trim()}>{children}</div>;
}

export function ResponsiveGrid({ children, variant = 'cards', className = '', style }) {
  return (
    <div className={`ui-responsive-grid ui-responsive-grid--${variant} ${className}`.trim()} style={style}>
      {children}
    </div>
  );
}

export function SummaryCard({ label, value, subtitle, icon, currencyPrefix, className = '' }) {
  return (
    <div className={`saas-kpi-card ui-summary-card ${className}`.trim()}>
      <div className="kpi-head">
        {icon && <span className="kpi-icon">{icon}</span>}
        <div className="saas-kpi-label">{label}</div>
      </div>
      <div className="saas-kpi-value mono">
        {currencyPrefix && <span className="kpi-currency">{currencyPrefix}</span>}
        {value}
      </div>
      {subtitle && <div className="saas-kpi-sub">{subtitle}</div>}
    </div>
  );
}

export function StatusBadge({ children, tone = 'neutral', className = '' }) {
  const toneClass = tone && tone !== 'neutral' ? `ui-badge--${tone}` : '';
  return <span className={`ui-badge ${toneClass} ${className}`.trim()}>{children}</span>;
}

export function SearchBar({ value, onChange, placeholder = 'Search...', onClear, className = '', ariaLabel }) {
  const handleClear = () => {
    if (onClear) onClear();
    else if (onChange) onChange({ target: { value: '' } });
  };

  return (
    <div className={`saas-header-search ui-search-bar ${className}`.trim()}>
      <Search className="ui-icon saas-search-icon" aria-hidden="true" />
      <input
        type="text"
        className="saas-search-input"
        placeholder={placeholder}
        aria-label={ariaLabel || placeholder}
        value={value}
        onChange={onChange}
      />
      {value && (
        <button
          type="button"
          className="saas-search-clear"
          onClick={handleClear}
          aria-label="Clear search"
          title="Clear search"
        >
          <X className="ui-icon" aria-hidden="true" />
        </button>
      )}
    </div>
  );
}

export function FilterGroup({ children, className = '' }) {
  return <div className={`saas-filter-pills-bar ui-filter-group ${className}`.trim()}>{children}</div>;
}

export function ResponsiveTabs({ tabs = [], activeId, onSelect, className = '' }) {
  return (
    <div className={`ui-responsive-tabs ${className}`.trim()} role="tablist">
      {tabs.map((tab) => {
        const isActive = activeId === tab.id;
        return (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={isActive}
            className={`ui-responsive-tab ${isActive ? 'active' : ''}`}
            onClick={() => onSelect(tab.id)}
          >
            {tab.label}
          </button>
        );
      })}
    </div>
  );
}

export function TableScrollContainer({ children, className = '', style }) {
  return (
    <div className={`table-scroll-container table-responsive ${className}`.trim()} style={style}>
      {children}
    </div>
  );
}

export function ActionButton({
  children,
  variant = 'outline',
  size = 'sm',
  icon,
  onClick,
  disabled = false,
  title,
  className = '',
  type = 'button',
  style
}) {
  return (
    <button
      type={type}
      className={`ui-btn ui-btn--${variant} ${size ? `ui-btn--${size}` : ''} ${className}`.trim()}
      onClick={onClick}
      disabled={disabled}
      title={title}
      style={style}
    >
      {icon}
      {children}
    </button>
  );
}

export function EmptyState({ icon, title, description, action, className = '', style }) {
  return (
    <div className={`ui-state ui-empty-state ${className}`.trim()} style={style}>
      {icon && <div className="ui-empty-state__icon">{icon}</div>}
      {title && <div className="ui-state__title">{title}</div>}
      {description && <div className="ui-empty-state__desc">{description}</div>}
      {action && <div className="ui-empty-state__action">{action}</div>}
    </div>
  );
}
