export type Json = string | number | boolean | null | { [key: string]: Json | undefined } | Json[];

export type Database = {
  // Allows to automatically instantiate createClient with right options
  // instead of createClient<Database, { PostgrestVersion: 'XX' }>(URL, KEY)
  __InternalSupabase: {
    PostgrestVersion: "17.1";
  };
  public: {
    Tables: {
      accounting_periods: {
        Row: {
          closed_at: string | null;
          closed_by: string | null;
          created_at: string;
          end_date: string;
          entity_id: string;
          id: string;
          reopen_reason: string | null;
          start_date: string;
          status: string;
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          closed_at?: string | null;
          closed_by?: string | null;
          created_at?: string;
          end_date: string;
          entity_id: string;
          id?: string;
          reopen_reason?: string | null;
          start_date: string;
          status?: string;
          updated_at?: string;
        };
        Update: {
          closed_at?: string | null;
          closed_by?: string | null;
          created_at?: string;
          end_date?: string;
          entity_id?: string;
          id?: string;
          reopen_reason?: string | null;
          start_date?: string;
          status?: string;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "accounting_periods_entity_id_fkey";
            columns: ["entity_id"];
            isOneToOne: false;
            referencedRelation: "entities";
            referencedColumns: ["id"];
          },
        ];
      };
      attachments: {
        Row: {
          created_at: string;
          entity_id: string;
          file_name: string;
          financial_transaction_id: string | null;
          id: string;
          journal_entry_id: string | null;
          mime_type: string | null;
          size_bytes: number | null;
          storage_path: string;
          updated_at: string;
          uploaded_by: string;
        };
        ComputedFields: never;
        Insert: {
          created_at?: string;
          entity_id: string;
          file_name: string;
          financial_transaction_id?: string | null;
          id?: string;
          journal_entry_id?: string | null;
          mime_type?: string | null;
          size_bytes?: number | null;
          storage_path: string;
          updated_at?: string;
          uploaded_by?: string;
        };
        Update: {
          created_at?: string;
          entity_id?: string;
          file_name?: string;
          financial_transaction_id?: string | null;
          id?: string;
          journal_entry_id?: string | null;
          mime_type?: string | null;
          size_bytes?: number | null;
          storage_path?: string;
          updated_at?: string;
          uploaded_by?: string;
        };
        Relationships: [
          {
            foreignKeyName: "attachments_entity_id_financial_transaction_id_fkey";
            columns: ["entity_id", "financial_transaction_id"];
            isOneToOne: false;
            referencedRelation: "financial_transactions";
            referencedColumns: ["entity_id", "id"];
          },
          {
            foreignKeyName: "attachments_entity_id_fkey";
            columns: ["entity_id"];
            isOneToOne: false;
            referencedRelation: "entities";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "attachments_entity_id_journal_entry_id_fkey";
            columns: ["entity_id", "journal_entry_id"];
            isOneToOne: false;
            referencedRelation: "journal_entries";
            referencedColumns: ["entity_id", "id"];
          },
        ];
      };
      audit_logs: {
        Row: {
          action: string;
          created_at: string;
          entity_id: string;
          id: number;
          new_values: Json | null;
          old_values: Json | null;
          reason: string | null;
          record_id: string | null;
          table_name: string;
          user_id: string | null;
        };
        ComputedFields: never;
        Insert: {
          action: string;
          created_at?: string;
          entity_id: string;
          id?: never;
          new_values?: Json | null;
          old_values?: Json | null;
          reason?: string | null;
          record_id?: string | null;
          table_name: string;
          user_id?: string | null;
        };
        Update: {
          action?: string;
          created_at?: string;
          entity_id?: string;
          id?: never;
          new_values?: Json | null;
          old_values?: Json | null;
          reason?: string | null;
          record_id?: string | null;
          table_name?: string;
          user_id?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "audit_logs_entity_id_fkey";
            columns: ["entity_id"];
            isOneToOne: false;
            referencedRelation: "entities";
            referencedColumns: ["id"];
          },
        ];
      };
      bank_accounts: {
        Row: {
          account_number: string | null;
          account_type: string;
          bank_code: string | null;
          branch: string | null;
          color: string | null;
          created_at: string;
          currency: string;
          entity_id: string;
          icon: string | null;
          id: string;
          institution_name: string;
          is_active: boolean;
          ledger_account_id: string;
          name: string;
          opening_balance: number | null;
          opening_balance_date: string | null;
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          account_number?: string | null;
          account_type?: string;
          bank_code?: string | null;
          branch?: string | null;
          color?: string | null;
          created_at?: string;
          currency?: string;
          entity_id: string;
          icon?: string | null;
          id?: string;
          institution_name: string;
          is_active?: boolean;
          ledger_account_id: string;
          name: string;
          opening_balance?: number | null;
          opening_balance_date?: string | null;
          updated_at?: string;
        };
        Update: {
          account_number?: string | null;
          account_type?: string;
          bank_code?: string | null;
          branch?: string | null;
          color?: string | null;
          created_at?: string;
          currency?: string;
          entity_id?: string;
          icon?: string | null;
          id?: string;
          institution_name?: string;
          is_active?: boolean;
          ledger_account_id?: string;
          name?: string;
          opening_balance?: number | null;
          opening_balance_date?: string | null;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "bank_accounts_entity_id_fkey";
            columns: ["entity_id"];
            isOneToOne: false;
            referencedRelation: "entities";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "bank_accounts_entity_id_ledger_account_id_fkey";
            columns: ["entity_id", "ledger_account_id"];
            isOneToOne: false;
            referencedRelation: "chart_of_accounts";
            referencedColumns: ["entity_id", "id"];
          },
        ];
      };
      bank_transactions: {
        Row: {
          amount: number;
          bank_account_id: string;
          bank_balance: number | null;
          complement: string | null;
          created_at: string;
          currency: string;
          dedupe_hash: string | null;
          direction: string;
          entity_id: string;
          exchange_rate: number | null;
          external_id: string | null;
          id: string;
          imported_at: string;
          imported_file_id: string | null;
          original_amount: number | null;
          original_description: string;
          original_history: string | null;
          processing_status: string;
          raw: Json | null;
          sequence: number;
          source_ref: string | null;
          txn_date: string;
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          amount: number;
          bank_account_id: string;
          bank_balance?: number | null;
          complement?: string | null;
          created_at?: string;
          currency?: string;
          dedupe_hash?: string | null;
          direction: string;
          entity_id: string;
          exchange_rate?: number | null;
          external_id?: string | null;
          id?: string;
          imported_at?: string;
          imported_file_id?: string | null;
          original_amount?: number | null;
          original_description: string;
          original_history?: string | null;
          processing_status?: string;
          raw?: Json | null;
          sequence?: number;
          source_ref?: string | null;
          txn_date: string;
          updated_at?: string;
        };
        Update: {
          amount?: number;
          bank_account_id?: string;
          bank_balance?: number | null;
          complement?: string | null;
          created_at?: string;
          currency?: string;
          dedupe_hash?: string | null;
          direction?: string;
          entity_id?: string;
          exchange_rate?: number | null;
          external_id?: string | null;
          id?: string;
          imported_at?: string;
          imported_file_id?: string | null;
          original_amount?: number | null;
          original_description?: string;
          original_history?: string | null;
          processing_status?: string;
          raw?: Json | null;
          sequence?: number;
          source_ref?: string | null;
          txn_date?: string;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "bank_transactions_entity_id_bank_account_id_fkey";
            columns: ["entity_id", "bank_account_id"];
            isOneToOne: false;
            referencedRelation: "bank_accounts";
            referencedColumns: ["entity_id", "id"];
          },
          {
            foreignKeyName: "bank_transactions_entity_id_fkey";
            columns: ["entity_id"];
            isOneToOne: false;
            referencedRelation: "entities";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "bank_transactions_entity_id_imported_file_id_fkey";
            columns: ["entity_id", "imported_file_id"];
            isOneToOne: false;
            referencedRelation: "imported_files";
            referencedColumns: ["entity_id", "id"];
          },
        ];
      };
      chart_of_accounts: {
        Row: {
          account_type: string;
          allow_classification: boolean;
          code: string;
          created_at: string;
          currency: string | null;
          description: string;
          entity_id: string;
          id: string;
          is_active: boolean;
          level: number;
          nature: number;
          parent_id: string | null;
          short_code: string | null;
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          account_type: string;
          allow_classification?: boolean;
          code: string;
          created_at?: string;
          currency?: string | null;
          description: string;
          entity_id: string;
          id?: string;
          is_active?: boolean;
          level: number;
          nature: number;
          parent_id?: string | null;
          short_code?: string | null;
          updated_at?: string;
        };
        Update: {
          account_type?: string;
          allow_classification?: boolean;
          code?: string;
          created_at?: string;
          currency?: string | null;
          description?: string;
          entity_id?: string;
          id?: string;
          is_active?: boolean;
          level?: number;
          nature?: number;
          parent_id?: string | null;
          short_code?: string | null;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "chart_of_accounts_entity_id_fkey";
            columns: ["entity_id"];
            isOneToOne: false;
            referencedRelation: "entities";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "chart_of_accounts_entity_id_parent_id_fkey";
            columns: ["entity_id", "parent_id"];
            isOneToOne: false;
            referencedRelation: "chart_of_accounts";
            referencedColumns: ["entity_id", "id"];
          },
        ];
      };
      classification_rules: {
        Row: {
          apply_retroactively: boolean;
          bank_account_id: string | null;
          created_at: string;
          direction: string | null;
          entity_id: string;
          id: string;
          institution_name: string | null;
          is_active: boolean;
          match_contact_id: string | null;
          match_type: string;
          max_amount: number | null;
          min_amount: number | null;
          name: string;
          pattern: string | null;
          priority: number;
          set_category_id: string | null;
          set_contact_id: string | null;
          set_reference: string | null;
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          apply_retroactively?: boolean;
          bank_account_id?: string | null;
          created_at?: string;
          direction?: string | null;
          entity_id: string;
          id?: string;
          institution_name?: string | null;
          is_active?: boolean;
          match_contact_id?: string | null;
          match_type?: string;
          max_amount?: number | null;
          min_amount?: number | null;
          name: string;
          pattern?: string | null;
          priority?: number;
          set_category_id?: string | null;
          set_contact_id?: string | null;
          set_reference?: string | null;
          updated_at?: string;
        };
        Update: {
          apply_retroactively?: boolean;
          bank_account_id?: string | null;
          created_at?: string;
          direction?: string | null;
          entity_id?: string;
          id?: string;
          institution_name?: string | null;
          is_active?: boolean;
          match_contact_id?: string | null;
          match_type?: string;
          max_amount?: number | null;
          min_amount?: number | null;
          name?: string;
          pattern?: string | null;
          priority?: number;
          set_category_id?: string | null;
          set_contact_id?: string | null;
          set_reference?: string | null;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "classification_rules_entity_id_bank_account_id_fkey";
            columns: ["entity_id", "bank_account_id"];
            isOneToOne: false;
            referencedRelation: "bank_accounts";
            referencedColumns: ["entity_id", "id"];
          },
          {
            foreignKeyName: "classification_rules_entity_id_fkey";
            columns: ["entity_id"];
            isOneToOne: false;
            referencedRelation: "entities";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "classification_rules_entity_id_match_contact_id_fkey";
            columns: ["entity_id", "match_contact_id"];
            isOneToOne: false;
            referencedRelation: "contacts";
            referencedColumns: ["entity_id", "id"];
          },
          {
            foreignKeyName: "classification_rules_entity_id_set_category_id_fkey";
            columns: ["entity_id", "set_category_id"];
            isOneToOne: false;
            referencedRelation: "financial_categories";
            referencedColumns: ["entity_id", "id"];
          },
          {
            foreignKeyName: "classification_rules_entity_id_set_contact_id_fkey";
            columns: ["entity_id", "set_contact_id"];
            isOneToOne: false;
            referencedRelation: "contacts";
            referencedColumns: ["entity_id", "id"];
          },
        ];
      };
      contacts: {
        Row: {
          created_at: string;
          default_category_id: string | null;
          default_reference: string | null;
          display_name: string | null;
          entity_id: string;
          id: string;
          is_active: boolean;
          kind: string;
          legal_name: string;
          notes: string | null;
          person_type: string;
          tax_id: string | null;
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          created_at?: string;
          default_category_id?: string | null;
          default_reference?: string | null;
          display_name?: string | null;
          entity_id: string;
          id?: string;
          is_active?: boolean;
          kind?: string;
          legal_name: string;
          notes?: string | null;
          person_type?: string;
          tax_id?: string | null;
          updated_at?: string;
        };
        Update: {
          created_at?: string;
          default_category_id?: string | null;
          default_reference?: string | null;
          display_name?: string | null;
          entity_id?: string;
          id?: string;
          is_active?: boolean;
          kind?: string;
          legal_name?: string;
          notes?: string | null;
          person_type?: string;
          tax_id?: string | null;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "contacts_entity_id_default_category_id_fkey";
            columns: ["entity_id", "default_category_id"];
            isOneToOne: false;
            referencedRelation: "financial_categories";
            referencedColumns: ["entity_id", "id"];
          },
          {
            foreignKeyName: "contacts_entity_id_fkey";
            columns: ["entity_id"];
            isOneToOne: false;
            referencedRelation: "entities";
            referencedColumns: ["id"];
          },
        ];
      };
      entities: {
        Row: {
          created_at: string;
          created_by: string;
          document: string | null;
          functional_currency: string;
          id: string;
          name: string;
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          created_at?: string;
          created_by: string;
          document?: string | null;
          functional_currency?: string;
          id?: string;
          name: string;
          updated_at?: string;
        };
        Update: {
          created_at?: string;
          created_by?: string;
          document?: string | null;
          functional_currency?: string;
          id?: string;
          name?: string;
          updated_at?: string;
        };
        Relationships: [];
      };
      entity_members: {
        Row: {
          created_at: string;
          entity_id: string;
          id: string;
          role: string;
          updated_at: string;
          user_id: string;
        };
        ComputedFields: never;
        Insert: {
          created_at?: string;
          entity_id: string;
          id?: string;
          role?: string;
          updated_at?: string;
          user_id: string;
        };
        Update: {
          created_at?: string;
          entity_id?: string;
          id?: string;
          role?: string;
          updated_at?: string;
          user_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "entity_members_entity_id_fkey";
            columns: ["entity_id"];
            isOneToOne: false;
            referencedRelation: "entities";
            referencedColumns: ["id"];
          },
        ];
      };
      exchange_rates: {
        Row: {
          created_at: string;
          currency: string;
          entity_id: string;
          id: string;
          rate: number;
          rate_date: string;
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          created_at?: string;
          currency: string;
          entity_id: string;
          id?: string;
          rate: number;
          rate_date: string;
          updated_at?: string;
        };
        Update: {
          created_at?: string;
          currency?: string;
          entity_id?: string;
          id?: string;
          rate?: number;
          rate_date?: string;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "exchange_rates_entity_id_fkey";
            columns: ["entity_id"];
            isOneToOne: false;
            referencedRelation: "entities";
            referencedColumns: ["id"];
          },
        ];
      };
      financial_categories: {
        Row: {
          created_at: string;
          entity_id: string;
          id: string;
          is_active: boolean;
          ledger_account_id: string;
          name: string;
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          created_at?: string;
          entity_id: string;
          id?: string;
          is_active?: boolean;
          ledger_account_id: string;
          name: string;
          updated_at?: string;
        };
        Update: {
          created_at?: string;
          entity_id?: string;
          id?: string;
          is_active?: boolean;
          ledger_account_id?: string;
          name?: string;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "financial_categories_entity_id_fkey";
            columns: ["entity_id"];
            isOneToOne: false;
            referencedRelation: "entities";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "financial_categories_entity_id_ledger_account_id_fkey";
            columns: ["entity_id", "ledger_account_id"];
            isOneToOne: false;
            referencedRelation: "chart_of_accounts";
            referencedColumns: ["entity_id", "id"];
          },
        ];
      };
      financial_journal_links: {
        Row: {
          created_at: string;
          entity_id: string;
          financial_transaction_id: string;
          id: string;
          journal_entry_id: string;
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          created_at?: string;
          entity_id: string;
          financial_transaction_id: string;
          id?: string;
          journal_entry_id: string;
          updated_at?: string;
        };
        Update: {
          created_at?: string;
          entity_id?: string;
          financial_transaction_id?: string;
          id?: string;
          journal_entry_id?: string;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "financial_journal_links_entity_id_financial_transaction_id_fkey";
            columns: ["entity_id", "financial_transaction_id"];
            isOneToOne: false;
            referencedRelation: "financial_transactions";
            referencedColumns: ["entity_id", "id"];
          },
          {
            foreignKeyName: "financial_journal_links_entity_id_fkey";
            columns: ["entity_id"];
            isOneToOne: false;
            referencedRelation: "entities";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "financial_journal_links_entity_id_journal_entry_id_fkey";
            columns: ["entity_id", "journal_entry_id"];
            isOneToOne: false;
            referencedRelation: "journal_entries";
            referencedColumns: ["entity_id", "id"];
          },
        ];
      };
      financial_splits: {
        Row: {
          amount: number;
          category_id: string;
          contact_id: string | null;
          created_at: string;
          entity_id: string;
          financial_transaction_id: string;
          id: string;
          reference: string | null;
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          amount: number;
          category_id: string;
          contact_id?: string | null;
          created_at?: string;
          entity_id: string;
          financial_transaction_id: string;
          id?: string;
          reference?: string | null;
          updated_at?: string;
        };
        Update: {
          amount?: number;
          category_id?: string;
          contact_id?: string | null;
          created_at?: string;
          entity_id?: string;
          financial_transaction_id?: string;
          id?: string;
          reference?: string | null;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "financial_splits_entity_id_category_id_fkey";
            columns: ["entity_id", "category_id"];
            isOneToOne: false;
            referencedRelation: "financial_categories";
            referencedColumns: ["entity_id", "id"];
          },
          {
            foreignKeyName: "financial_splits_entity_id_contact_id_fkey";
            columns: ["entity_id", "contact_id"];
            isOneToOne: false;
            referencedRelation: "contacts";
            referencedColumns: ["entity_id", "id"];
          },
          {
            foreignKeyName: "financial_splits_entity_id_financial_transaction_id_fkey";
            columns: ["entity_id", "financial_transaction_id"];
            isOneToOne: false;
            referencedRelation: "financial_transactions";
            referencedColumns: ["entity_id", "id"];
          },
          {
            foreignKeyName: "financial_splits_entity_id_fkey";
            columns: ["entity_id"];
            isOneToOne: false;
            referencedRelation: "entities";
            referencedColumns: ["id"];
          },
        ];
      };
      financial_transactions: {
        Row: {
          accounting_status: string;
          amount: number;
          bank_account_id: string;
          bank_transaction_id: string | null;
          category_id: string | null;
          classification_status: string;
          competence_date: string;
          contact_id: string | null;
          created_at: string;
          entity_id: string;
          id: string;
          ignore_reason: string | null;
          notes: string | null;
          reconciliation_status: string;
          reference: string | null;
          txn_date: string;
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          accounting_status?: string;
          amount: number;
          bank_account_id: string;
          bank_transaction_id?: string | null;
          category_id?: string | null;
          classification_status?: string;
          competence_date: string;
          contact_id?: string | null;
          created_at?: string;
          entity_id: string;
          id?: string;
          ignore_reason?: string | null;
          notes?: string | null;
          reconciliation_status?: string;
          reference?: string | null;
          txn_date: string;
          updated_at?: string;
        };
        Update: {
          accounting_status?: string;
          amount?: number;
          bank_account_id?: string;
          bank_transaction_id?: string | null;
          category_id?: string | null;
          classification_status?: string;
          competence_date?: string;
          contact_id?: string | null;
          created_at?: string;
          entity_id?: string;
          id?: string;
          ignore_reason?: string | null;
          notes?: string | null;
          reconciliation_status?: string;
          reference?: string | null;
          txn_date?: string;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "financial_transactions_entity_id_bank_account_id_fkey";
            columns: ["entity_id", "bank_account_id"];
            isOneToOne: false;
            referencedRelation: "bank_accounts";
            referencedColumns: ["entity_id", "id"];
          },
          {
            foreignKeyName: "financial_transactions_entity_id_bank_transaction_id_fkey";
            columns: ["entity_id", "bank_transaction_id"];
            isOneToOne: false;
            referencedRelation: "bank_transactions";
            referencedColumns: ["entity_id", "id"];
          },
          {
            foreignKeyName: "financial_transactions_entity_id_category_id_fkey";
            columns: ["entity_id", "category_id"];
            isOneToOne: false;
            referencedRelation: "financial_categories";
            referencedColumns: ["entity_id", "id"];
          },
          {
            foreignKeyName: "financial_transactions_entity_id_contact_id_fkey";
            columns: ["entity_id", "contact_id"];
            isOneToOne: false;
            referencedRelation: "contacts";
            referencedColumns: ["entity_id", "id"];
          },
          {
            foreignKeyName: "financial_transactions_entity_id_fkey";
            columns: ["entity_id"];
            isOneToOne: false;
            referencedRelation: "entities";
            referencedColumns: ["id"];
          },
        ];
      };
      import_batches: {
        Row: {
          bank_account_id: string | null;
          confirmed_at: string | null;
          created_at: string;
          created_by: string;
          entity_id: string;
          id: string;
          stats: NonNullable<Json>;
          status: string;
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          bank_account_id?: string | null;
          confirmed_at?: string | null;
          created_at?: string;
          created_by?: string;
          entity_id: string;
          id?: string;
          stats?: NonNullable<Json>;
          status?: string;
          updated_at?: string;
        };
        Update: {
          bank_account_id?: string | null;
          confirmed_at?: string | null;
          created_at?: string;
          created_by?: string;
          entity_id?: string;
          id?: string;
          stats?: NonNullable<Json>;
          status?: string;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "import_batches_entity_id_bank_account_id_fkey";
            columns: ["entity_id", "bank_account_id"];
            isOneToOne: false;
            referencedRelation: "bank_accounts";
            referencedColumns: ["entity_id", "id"];
          },
          {
            foreignKeyName: "import_batches_entity_id_fkey";
            columns: ["entity_id"];
            isOneToOne: false;
            referencedRelation: "entities";
            referencedColumns: ["id"];
          },
        ];
      };
      imported_files: {
        Row: {
          batch_id: string;
          closing_balance: number | null;
          created_at: string;
          currency: string | null;
          detected_account: string | null;
          detected_institution: string | null;
          entity_id: string;
          file_name: string;
          format: string;
          id: string;
          mime_type: string | null;
          opening_balance: number | null;
          period_end: string | null;
          period_start: string | null;
          sha256: string;
          size_bytes: number | null;
          status: string;
          storage_path: string | null;
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          batch_id: string;
          closing_balance?: number | null;
          created_at?: string;
          currency?: string | null;
          detected_account?: string | null;
          detected_institution?: string | null;
          entity_id: string;
          file_name: string;
          format: string;
          id?: string;
          mime_type?: string | null;
          opening_balance?: number | null;
          period_end?: string | null;
          period_start?: string | null;
          sha256: string;
          size_bytes?: number | null;
          status?: string;
          storage_path?: string | null;
          updated_at?: string;
        };
        Update: {
          batch_id?: string;
          closing_balance?: number | null;
          created_at?: string;
          currency?: string | null;
          detected_account?: string | null;
          detected_institution?: string | null;
          entity_id?: string;
          file_name?: string;
          format?: string;
          id?: string;
          mime_type?: string | null;
          opening_balance?: number | null;
          period_end?: string | null;
          period_start?: string | null;
          sha256?: string;
          size_bytes?: number | null;
          status?: string;
          storage_path?: string | null;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "imported_files_entity_id_batch_id_fkey";
            columns: ["entity_id", "batch_id"];
            isOneToOne: false;
            referencedRelation: "import_batches";
            referencedColumns: ["entity_id", "id"];
          },
          {
            foreignKeyName: "imported_files_entity_id_fkey";
            columns: ["entity_id"];
            isOneToOne: false;
            referencedRelation: "entities";
            referencedColumns: ["id"];
          },
        ];
      };
      journal_entries: {
        Row: {
          created_at: string;
          created_by: string;
          description: string;
          entity_id: string;
          entry_date: string;
          id: string;
          idempotency_key: string | null;
          origin: string;
          posted_at: string | null;
          reversal_of: string | null;
          status: string;
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          created_at?: string;
          created_by?: string;
          description: string;
          entity_id: string;
          entry_date: string;
          id?: string;
          idempotency_key?: string | null;
          origin?: string;
          posted_at?: string | null;
          reversal_of?: string | null;
          status?: string;
          updated_at?: string;
        };
        Update: {
          created_at?: string;
          created_by?: string;
          description?: string;
          entity_id?: string;
          entry_date?: string;
          id?: string;
          idempotency_key?: string | null;
          origin?: string;
          posted_at?: string | null;
          reversal_of?: string | null;
          status?: string;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "journal_entries_entity_id_fkey";
            columns: ["entity_id"];
            isOneToOne: false;
            referencedRelation: "entities";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "journal_entries_entity_id_reversal_of_fkey";
            columns: ["entity_id", "reversal_of"];
            isOneToOne: false;
            referencedRelation: "journal_entries";
            referencedColumns: ["entity_id", "id"];
          },
        ];
      };
      journal_entry_lines: {
        Row: {
          account_id: string;
          contact_id: string | null;
          created_at: string;
          credit: number;
          currency: string | null;
          debit: number;
          entity_id: string;
          entry_id: string;
          exchange_rate: number | null;
          id: string;
          line_no: number;
          memo: string | null;
          original_amount: number | null;
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          account_id: string;
          contact_id?: string | null;
          created_at?: string;
          credit?: number;
          currency?: string | null;
          debit?: number;
          entity_id: string;
          entry_id: string;
          exchange_rate?: number | null;
          id?: string;
          line_no?: number;
          memo?: string | null;
          original_amount?: number | null;
          updated_at?: string;
        };
        Update: {
          account_id?: string;
          contact_id?: string | null;
          created_at?: string;
          credit?: number;
          currency?: string | null;
          debit?: number;
          entity_id?: string;
          entry_id?: string;
          exchange_rate?: number | null;
          id?: string;
          line_no?: number;
          memo?: string | null;
          original_amount?: number | null;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "journal_entry_lines_entity_id_account_id_fkey";
            columns: ["entity_id", "account_id"];
            isOneToOne: false;
            referencedRelation: "chart_of_accounts";
            referencedColumns: ["entity_id", "id"];
          },
          {
            foreignKeyName: "journal_entry_lines_entity_id_contact_id_fkey";
            columns: ["entity_id", "contact_id"];
            isOneToOne: false;
            referencedRelation: "contacts";
            referencedColumns: ["entity_id", "id"];
          },
          {
            foreignKeyName: "journal_entry_lines_entity_id_entry_id_fkey";
            columns: ["entity_id", "entry_id"];
            isOneToOne: false;
            referencedRelation: "journal_entries";
            referencedColumns: ["entity_id", "id"];
          },
          {
            foreignKeyName: "journal_entry_lines_entity_id_fkey";
            columns: ["entity_id"];
            isOneToOne: false;
            referencedRelation: "entities";
            referencedColumns: ["id"];
          },
        ];
      };
      reconciliation_items: {
        Row: {
          bank_transaction_id: string | null;
          created_at: string;
          entity_id: string;
          id: string;
          journal_entry_line_id: string | null;
          reconciliation_id: string;
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          bank_transaction_id?: string | null;
          created_at?: string;
          entity_id: string;
          id?: string;
          journal_entry_line_id?: string | null;
          reconciliation_id: string;
          updated_at?: string;
        };
        Update: {
          bank_transaction_id?: string | null;
          created_at?: string;
          entity_id?: string;
          id?: string;
          journal_entry_line_id?: string | null;
          reconciliation_id?: string;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "reconciliation_items_entity_id_bank_transaction_id_fkey";
            columns: ["entity_id", "bank_transaction_id"];
            isOneToOne: false;
            referencedRelation: "bank_transactions";
            referencedColumns: ["entity_id", "id"];
          },
          {
            foreignKeyName: "reconciliation_items_entity_id_fkey";
            columns: ["entity_id"];
            isOneToOne: false;
            referencedRelation: "entities";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "reconciliation_items_entity_id_journal_entry_line_id_fkey";
            columns: ["entity_id", "journal_entry_line_id"];
            isOneToOne: false;
            referencedRelation: "journal_entry_lines";
            referencedColumns: ["entity_id", "id"];
          },
          {
            foreignKeyName: "reconciliation_items_entity_id_reconciliation_id_fkey";
            columns: ["entity_id", "reconciliation_id"];
            isOneToOne: false;
            referencedRelation: "reconciliations";
            referencedColumns: ["entity_id", "id"];
          },
        ];
      };
      reconciliations: {
        Row: {
          account_id: string;
          bank_account_id: string | null;
          created_at: string;
          difference: number | null;
          entity_id: string;
          id: string;
          ledger_balance: number | null;
          notes: string | null;
          period_end: string;
          period_start: string;
          statement_balance: number | null;
          status: string;
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          account_id: string;
          bank_account_id?: string | null;
          created_at?: string;
          difference?: number | null;
          entity_id: string;
          id?: string;
          ledger_balance?: number | null;
          notes?: string | null;
          period_end: string;
          period_start: string;
          statement_balance?: number | null;
          status?: string;
          updated_at?: string;
        };
        Update: {
          account_id?: string;
          bank_account_id?: string | null;
          created_at?: string;
          difference?: number | null;
          entity_id?: string;
          id?: string;
          ledger_balance?: number | null;
          notes?: string | null;
          period_end?: string;
          period_start?: string;
          statement_balance?: number | null;
          status?: string;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "reconciliations_entity_id_account_id_fkey";
            columns: ["entity_id", "account_id"];
            isOneToOne: false;
            referencedRelation: "chart_of_accounts";
            referencedColumns: ["entity_id", "id"];
          },
          {
            foreignKeyName: "reconciliations_entity_id_bank_account_id_fkey";
            columns: ["entity_id", "bank_account_id"];
            isOneToOne: false;
            referencedRelation: "bank_accounts";
            referencedColumns: ["entity_id", "id"];
          },
          {
            foreignKeyName: "reconciliations_entity_id_fkey";
            columns: ["entity_id"];
            isOneToOne: false;
            referencedRelation: "entities";
            referencedColumns: ["id"];
          },
        ];
      };
      transaction_sources: {
        Row: {
          bank_transaction_id: string;
          created_at: string;
          entity_id: string;
          id: string;
          imported_file_id: string;
          raw: Json | null;
          source_line: number | null;
          source_page: number | null;
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          bank_transaction_id: string;
          created_at?: string;
          entity_id: string;
          id?: string;
          imported_file_id: string;
          raw?: Json | null;
          source_line?: number | null;
          source_page?: number | null;
          updated_at?: string;
        };
        Update: {
          bank_transaction_id?: string;
          created_at?: string;
          entity_id?: string;
          id?: string;
          imported_file_id?: string;
          raw?: Json | null;
          source_line?: number | null;
          source_page?: number | null;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "transaction_sources_entity_id_bank_transaction_id_fkey";
            columns: ["entity_id", "bank_transaction_id"];
            isOneToOne: false;
            referencedRelation: "bank_transactions";
            referencedColumns: ["entity_id", "id"];
          },
          {
            foreignKeyName: "transaction_sources_entity_id_fkey";
            columns: ["entity_id"];
            isOneToOne: false;
            referencedRelation: "entities";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "transaction_sources_entity_id_imported_file_id_fkey";
            columns: ["entity_id", "imported_file_id"];
            isOneToOne: false;
            referencedRelation: "imported_files";
            referencedColumns: ["entity_id", "id"];
          },
        ];
      };
      transfer_matches: {
        Row: {
          created_at: string;
          entity_id: string;
          id: string;
          incoming_transaction_id: string;
          outgoing_transaction_id: string;
          status: string;
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          created_at?: string;
          entity_id: string;
          id?: string;
          incoming_transaction_id: string;
          outgoing_transaction_id: string;
          status?: string;
          updated_at?: string;
        };
        Update: {
          created_at?: string;
          entity_id?: string;
          id?: string;
          incoming_transaction_id?: string;
          outgoing_transaction_id?: string;
          status?: string;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "transfer_matches_entity_id_fkey";
            columns: ["entity_id"];
            isOneToOne: false;
            referencedRelation: "entities";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "transfer_matches_entity_id_incoming_transaction_id_fkey";
            columns: ["entity_id", "incoming_transaction_id"];
            isOneToOne: false;
            referencedRelation: "financial_transactions";
            referencedColumns: ["entity_id", "id"];
          },
          {
            foreignKeyName: "transfer_matches_entity_id_outgoing_transaction_id_fkey";
            columns: ["entity_id", "outgoing_transaction_id"];
            isOneToOne: false;
            referencedRelation: "financial_transactions";
            referencedColumns: ["entity_id", "id"];
          },
        ];
      };
      user_settings: {
        Row: {
          active_entity_id: string | null;
          created_at: string;
          preferences: NonNullable<Json>;
          theme: string;
          updated_at: string;
          user_id: string;
        };
        ComputedFields: never;
        Insert: {
          active_entity_id?: string | null;
          created_at?: string;
          preferences?: NonNullable<Json>;
          theme?: string;
          updated_at?: string;
          user_id: string;
        };
        Update: {
          active_entity_id?: string | null;
          created_at?: string;
          preferences?: NonNullable<Json>;
          theme?: string;
          updated_at?: string;
          user_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "user_settings_active_entity_id_fkey";
            columns: ["active_entity_id"];
            isOneToOne: false;
            referencedRelation: "entities";
            referencedColumns: ["id"];
          },
        ];
      };
    };
    Views: {
      [_ in never]: never;
    };
    Functions: {
      assert_period_open: {
        Args: { _date: string; _entity: string };
        Returns: undefined;
      };
      bootstrap_entity: { Args: { _name: string }; Returns: string };
      create_entity: { Args: { _name: string }; Returns: string };
      import_chart_of_accounts: {
        Args: { _accounts: Json; _entity: string };
        Returns: number;
      };
      is_entity_member: {
        Args: { _entity: string; _min?: string };
        Returns: boolean;
      };
      post_journal_entry: {
        Args: {
          _description: string;
          _entity: string;
          _entry_date: string;
          _idempotency_key?: string;
          _lines: Json;
          _origin?: string;
        };
        Returns: string;
      };
      storage_entity_id: { Args: { _name: string }; Returns: string };
    };
    Enums: {
      [_ in never]: never;
    };
    CompositeTypes: {
      [_ in never]: never;
    };
  };
};

type DatabaseWithoutInternals = Omit<Database, "__InternalSupabase">;

type DefaultSchema = DatabaseWithoutInternals[Extract<keyof Database, "public">];

export type Tables<
  DefaultSchemaTableNameOrOptions extends
    | keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  }
    ? keyof (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
        DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals;
}
  ? (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
      DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])[TableName] extends {
      Row: infer R;
    }
    ? R
    : never
  : DefaultSchemaTableNameOrOptions extends keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
    ? (DefaultSchema["Tables"] & DefaultSchema["Views"])[DefaultSchemaTableNameOrOptions] extends {
        Row: infer R;
      }
      ? R
      : never
    : never;

export type TablesInsert<
  DefaultSchemaTableNameOrOptions extends
    keyof DefaultSchema["Tables"] | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals;
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Insert: infer I;
    }
    ? I
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Insert: infer I;
      }
      ? I
      : never
    : never;

export type TablesUpdate<
  DefaultSchemaTableNameOrOptions extends
    keyof DefaultSchema["Tables"] | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals;
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Update: infer U;
    }
    ? U
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Update: infer U;
      }
      ? U
      : never
    : never;

export type Enums<
  DefaultSchemaEnumNameOrOptions extends
    keyof DefaultSchema["Enums"] | { schema: keyof DatabaseWithoutInternals },
  EnumName extends (DefaultSchemaEnumNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"]
    : never) = never,
> = DefaultSchemaEnumNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals;
}
  ? DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"][EnumName]
  : DefaultSchemaEnumNameOrOptions extends keyof DefaultSchema["Enums"]
    ? DefaultSchema["Enums"][DefaultSchemaEnumNameOrOptions]
    : never;

export type CompositeTypes<
  PublicCompositeTypeNameOrOptions extends
    keyof DefaultSchema["CompositeTypes"] | { schema: keyof DatabaseWithoutInternals },
  CompositeTypeName extends (PublicCompositeTypeNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  }
    ? keyof DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"]
    : never) = never,
> = PublicCompositeTypeNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals;
}
  ? DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"][CompositeTypeName]
  : PublicCompositeTypeNameOrOptions extends keyof DefaultSchema["CompositeTypes"]
    ? DefaultSchema["CompositeTypes"][PublicCompositeTypeNameOrOptions]
    : never;

export const Constants = {
  public: {
    Enums: {},
  },
} as const;
