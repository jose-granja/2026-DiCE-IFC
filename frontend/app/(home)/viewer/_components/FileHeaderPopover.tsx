"use client";

import { useTranslations } from "next-intl";
import { FileText } from "lucide-react";

import { fileHeaderSections } from "@/lib/ifc/file-header";
import type { FileHeader } from "@/lib/ifc/types";
import { Button } from "@/components/ui/button";
import {
  Popover,
  PopoverContent,
  PopoverDescription,
  PopoverHeader,
  PopoverTitle,
  PopoverTrigger,
} from "@/components/ui/popover";

/**
 * A model row's file header: every attribute of FILE_DESCRIPTION, FILE_NAME
 * and FILE_SCHEMA, as the file wrote it (decoded), empty ones included, each
 * under its own label and its ISO 10303-21 name. Read from the summary the
 * worker returned on load; opening it asks the worker nothing.
 */
export function FileHeaderPopover({
  modelName,
  header,
}: {
  modelName: string;
  header: FileHeader | undefined;
}) {
  const t = useTranslations("viewer.modelList.header");
  const sections = header ? fileHeaderSections(header) : [];

  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          aria-label={t("button", { name: modelName })}
          title={t("button", { name: modelName })}
        >
          <FileText className="h-4 w-4" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        data-file-header
        collisionPadding={8}
        className="max-h-(--radix-popover-content-available-height) w-96 max-w-[calc(100vw-2rem)] overflow-y-auto p-3"
      >
        <PopoverHeader className="mb-2">
          <PopoverTitle>{t("title")}</PopoverTitle>
          <PopoverDescription className="truncate text-xs" title={modelName}>
            {modelName}
          </PopoverDescription>
        </PopoverHeader>

        {sections.length === 0 ? (
          <p className="text-muted-foreground text-xs">{t("noHeader")}</p>
        ) : (
          <div className="flex flex-col gap-3">
            {sections.map((section) => (
              <section key={section.record} aria-label={section.record}>
                <h3 className="text-muted-foreground mb-1 font-mono text-[11px] tracking-wide">
                  {section.record}
                </h3>
                <dl className="divide-y rounded-md border text-xs">
                  {section.fields.map((field) => (
                    <div
                      key={field.key}
                      data-header-field={field.stepName}
                      className="grid grid-cols-[8.5rem_1fr] gap-2 px-2 py-1.5"
                    >
                      <dt className="min-w-0">
                        <span className="block">{t(`fields.${field.key}`)}</span>
                        <span className="text-muted-foreground block font-mono text-[10px]">
                          {field.stepName}
                        </span>
                      </dt>
                      <dd className="min-w-0 space-y-1 select-text break-words">
                        {field.values.length === 0 ? (
                          <span className="text-muted-foreground italic">{t("notGiven")}</span>
                        ) : (
                          field.values.map((value, index) => (
                            <span key={index} className="block">
                              {value}
                            </span>
                          ))
                        )}
                      </dd>
                    </div>
                  ))}
                </dl>
              </section>
            ))}
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}

export default FileHeaderPopover;
