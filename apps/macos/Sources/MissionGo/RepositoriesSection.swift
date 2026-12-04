import MissionGoNodeCore
import SwiftUI

struct RepositoriesSection: View {
    @EnvironmentObject private var model: AppModel

    /// Keep long product and repository lists within the window.
    private static let visibleRows = 5
    private static let rowHeight: CGFloat = 50

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                SectionTitle(text: "仓库")
                Spacer()
                if model.profile != nil {
                    Button("刷新") { model.refreshProfile() }
                        .disabled(!model.savingProductIds.isEmpty || model.savingNickname)
                }
            }
            if model.profile != nil, let error = model.profileError {
                WrappingCaption(text: error, color: .red)
            }
            WrappingCaption(text: "在 Web 产品设置登记代码仓库，再分别选择本机的 Git 根目录。")
            if model.profile == nil {
                if let error = model.profileError {
                    WrappingCaption(text: error, color: .red)
                    Button("重试") { model.refreshProfile() }
                        .font(.caption)
                } else {
                    HStack(spacing: 6) {
                        ProgressView().controlSize(.mini)
                        Text("正在读取产品…").font(.caption).foregroundStyle(.secondary)
                    }
                }
            } else if model.products.isEmpty {
                WrappingCaption(text: "当前账号下还没有可以映射的产品。")
            } else if rowCount > Self.visibleRows {
                ScrollView {
                    rows.padding(.trailing, 8)
                }
                .frame(height: CGFloat(RepositoriesSection.visibleRows) * RepositoriesSection.rowHeight)
            } else {
                rows
            }
        }
        .onAppear { model.refreshProfile() }
    }

    private var rowCount: Int {
        model.products.reduce(0) { count, product in
            count + 1 + model.registeredRepositories(for: product).count
        }
    }

    private var rows: some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(model.products, id: \.id) { product in
                RepoRow(product: product)
            }
        }
    }
}

private struct RepoRow: View {
    @EnvironmentObject private var model: AppModel
    let product: NodeProfile.Product

    var body: some View {
        let repositories = model.registeredRepositories(for: product)
        if repositories.isEmpty {
            legacyRow
        } else {
            VStack(alignment: .leading, spacing: 4) {
                Text("\(product.keyPrefix) · \(product.name)")
                ForEach(repositories, id: \.id) { repository in
                    HStack {
                        VStack(alignment: .leading) {
                            Text(repository.name).font(.caption)
                            Text(repository.repoPath.map { PathDisplay.abbreviate($0) } ?? "未绑定")
                                .font(.caption).foregroundStyle(.secondary)
                                .lineLimit(1).truncationMode(.middle)
                        }
                        Spacer()
                        Button("选择文件夹…") { model.saveCheckout(for: product, repository: repository) }
                        if repository.repoPath != nil {
                            Button("清除") { model.saveCheckout(for: product, repository: repository, remove: true) }
                        }
                    }
                    .disabled(!model.savingProductIds.isEmpty || model.savingNickname)
                }
                if model.savingProductIds.contains(product.id) { ProgressView().controlSize(.mini) }
                if let notice = model.repoNotices[product.id] {
                    WrappingCaption(text: notice.text, color: .red)
                }
            }
        }
    }

    @ViewBuilder private var legacyRow: some View {
        let path = model.repoPath(for: product.id)
        let saving = model.savingProductIds.contains(product.id)
        VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 6) {
                Text("\(product.keyPrefix) · \(product.name)")
                    .lineLimit(1)
                Spacer(minLength: 4)
                if saving {
                    ProgressView().controlSize(.mini)
                }
                chooser(currentPath: path)
                    .disabled(!model.savingProductIds.isEmpty || model.savingNickname)
                if path != nil {
                    Button {
                        model.clearFolder(for: product)
                    } label: {
                        Image(systemName: "xmark.circle")
                    }
                    .buttonStyle(.borderless)
                    .help("清除这个产品的仓库映射")
                    .disabled(!model.savingProductIds.isEmpty || model.savingNickname)
                }
            }
            Text(path.map { PathDisplay.abbreviate($0) } ?? "未选择")
                .font(.caption)
                .foregroundColor(path == nil ? Color(nsColor: .tertiaryLabelColor) : .secondary)
                .lineLimit(1)
                .truncationMode(.middle)
                .help(path ?? "")
            if let notice = model.repoNotices[product.id] {
                WrappingCaption(text: notice.text, color: notice.kind == .error ? .red : .orange)
            }
        }
    }

    @ViewBuilder
    private func chooser(currentPath: String?) -> some View {
        let suggestions = RepoFolderCheck.suggestions(
            keyPrefix: product.keyPrefix,
            productName: product.name,
            candidates: model.candidates,
            excluding: currentPath
        )
        if suggestions.isEmpty {
            Button("选择文件夹…") { model.chooseFolder(for: product) }
                .buttonStyle(.borderless)
        } else {
            // Only mappings explicitly chosen for this node, never another
            // application's project history.
            Menu {
                Section("本机已映射的仓库") {
                    ForEach(suggestions, id: \.path) { candidate in
                        Button(PathDisplay.abbreviate(candidate.path)) {
                            model.assign(candidate.path, to: product)
                        }
                    }
                }
                Divider()
                Button("其他文件夹…") { model.chooseFolder(for: product) }
            } label: {
                Text("选择文件夹…")
            } primaryAction: {
                model.chooseFolder(for: product)
            }
            .menuStyle(.borderlessButton)
            .fixedSize()
        }
    }
}
