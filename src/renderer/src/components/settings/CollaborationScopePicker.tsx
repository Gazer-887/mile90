import { t } from '@shared/i18n/index.js';
import { useI18n } from '@renderer/i18n';
import React, { useId } from 'react';
import type { CollaborationScope, Project } from '@shared/contracts';

export const CollaborationScopePicker: React.FC<{
  value: CollaborationScope;
  projects: readonly Project[];
  onChange: (scope: CollaborationScope) => void;
}> = ({ value, projects, onChange }) => {
  useI18n();
  const radioName = useId();
  return (
    <fieldset className="space-y-2 text-[length:var(--fs-xs)]">
      <legend className="font-medium text-[var(--text-secondary)]">{t('settings.c.scope.availability')}</legend>
      <label className="flex cursor-pointer items-center gap-2">
        <input
          type="radio"
          name={radioName}
          checked={value.kind === 'global'}
          onChange={() => onChange({ kind: 'global' })}
        />
        {t('settings.c.scope.global')}
      </label>
      <label className="flex cursor-pointer items-center gap-2">
        <input
          type="radio"
          name={radioName}
          checked={value.kind === 'projects'}
          onChange={() =>
            onChange({
              kind: 'projects',
              projectIds: value.kind === 'projects' ? value.projectIds : [],
            })
          }
        />
        {t('settings.c.scope.selectedProjects')}
      </label>
      {value.kind === 'projects' ? (
        <div className="max-h-40 space-y-1 overflow-y-auto pl-5 thin-scrollbar">
          {projects.length === 0 ? (
            <div className="text-[var(--text-muted)]">{t('settings.c.scope.noRegisteredProjectsYouCanSave')}</div>
          ) : (
            projects.map((project) => (
              <label key={project.id} className="flex cursor-pointer items-center gap-2">
                <input
                  type="checkbox"
                  checked={value.projectIds.includes(project.id)}
                  onChange={(event) =>
                    onChange({
                      kind: 'projects',
                      projectIds: event.target.checked
                        ? [...value.projectIds, project.id]
                        : value.projectIds.filter((id) => id !== project.id),
                    })
                  }
                />
                <span className="truncate">{project.name}</span>
              </label>
            ))
          )}
        </div>
      ) : null}
    </fieldset>
  );
};
